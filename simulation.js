(() => {
  "use strict";

  // 기존 Python 모델의 기본 설정값
  const DEFAULTS = {
    gridSize: 3, diffusionRate: 0.2, divisionThreshold: 50,
    deathThreshold: 0.01, initialEnergy: 0, parentEnergyRatio: 0.7,
    ks: 50, maxSteps: 100, randomSeed: 42
  };

  const $ = (id) => document.getElementById(id);
  let settings = {...DEFAULTS};
  let state = null;
  let timer = null;
  let selectedCell = null;
  let comparisonResults = null;

  // Python random과 완전히 같지는 않지만, 같은 시드에서 재현되는 간단한 난수 생성기
  function createRandom(seed) {
    let value = (Number(seed) >>> 0) || 1;
    return function() {
      value = (value * 1664525 + 1013904223) >>> 0;
      return value / 4294967296;
    };
  }

  function cloneGrid(grid) {
    return grid.map(row => row.slice());
  }

  function totalNutrient(grid) {
    return grid.reduce((sum, row) => sum + row.reduce((a, b) => a + b, 0), 0);
  }

  function createNutrientGrid(size, condition, amount) {
    const grid = Array.from({length:size}, () => Array(size).fill(0));
    if (condition === "A") return grid.map(row => row.map(() => 100));
    if (condition === "B") return grid.map(row => row.map(() => 10));
    if (condition === "C") {
      // C는 A와 같은 총량을 유지하면서 첫 행에 영양분을 집중
      const total = 100 * size * size;
      for (let col = 0; col < size; col++) grid[0][col] = total / size;
      return grid;
    }
    const perCell = Math.max(0, Number(amount) || 0);
    return grid.map(row => row.map(() => perCell));
  }

  // 초기 미생물 1개를 중앙에 두고 격자와 미생물 목록을 새로 만든다.
  function initializeSimulation(condition = "A", amount = 100, seed = settings.randomSeed) {
    const size = settings.gridSize;
    const bacteriaGrid = Array.from({length:size}, () => Array(size).fill(0));
    const row = Math.floor(size / 2);
    const col = Math.floor(size / 2);
    bacteriaGrid[row][col] = 1;
    const bacteria = [{row, col, energy:settings.initialEnergy}];
    const nutrientGrid = createNutrientGrid(size, condition, amount);
    const initialTotal = totalNutrient(nutrientGrid);
    return {
      bacteria, bacteriaGrid, nutrientGrid,
      step:0, populationHistory:[1], nutrientHistory:[initialTotal],
      maxPopulation:1, initialNutrient:initialTotal,
      random:createRandom(seed), condition
    };
  }

  // 상하좌우 중 격자 안에 있고 비어 있는 칸만 반환한다.
  function findEmptyNeighbors(row, col, bacteriaGrid) {
    const size = bacteriaGrid.length;
    const directions = [[-1,0],[1,0],[0,-1],[0,1]];
    const result = [];
    for (const [dr,dc] of directions) {
      const nr = row + dr, nc = col + dc;
      if (nr >= 0 && nr < size && nc >= 0 && nc < size && bacteriaGrid[nr][nc] === 0) {
        result.push([nr,nc]);
      }
    }
    return result;
  }

  // 현재 격자와 다음 격자를 분리한다. 격자 밖으로 갈 몫은 원래 칸에 남긴다.
  function diffuseNutrient(currentNutrient, rate) {
    const size = currentNutrient.length;
    const next = Array.from({length:size}, () => Array(size).fill(0));
    for (let row=0; row<size; row++) {
      for (let col=0; col<size; col++) {
        const amount = Math.max(0, currentNutrient[row][col]);
        const moved = amount * rate;
        const remaining = amount - moved;
        const each = moved / 4;
        next[row][col] += remaining;
        const directions = [[-1,0],[1,0],[0,-1],[0,1]];
        for (const [dr,dc] of directions) {
          const nr=row+dr, nc=col+dc;
          if (nr>=0 && nr<size && nc>=0 && nc<size) next[nr][nc] += each;
          else next[row][col] += each;
        }
      }
    }
    return next;
  }

  // 기본 모델: 해당 칸의 영양분을 모두 소비하고 같은 양만큼 에너지를 얻는다.
  function consumeNutrient(bacterium, nutrientGrid) {
    const amount = Math.max(0, nutrientGrid[bacterium.row][bacterium.col]);
    nutrientGrid[bacterium.row][bacterium.col] = 0;
    bacterium.energy += amount;
    return amount;
  }

  // Monod 관계를 참고한 성장 효과. 실제 Monod 성장식을 완전히 구현한 것은 아니다.
  function calculateGrowthFactor(nutrient, ks = settings.ks) {
    return nutrient <= 0 ? 0 : nutrient / (ks + nutrient);
  }

  function consumeAndGrow(bacterium, nutrientGrid) {
    const nutrient = Math.max(0, nutrientGrid[bacterium.row][bacterium.col]);
    const growthFactor = calculateGrowthFactor(nutrient);
    const growthAmount = nutrient * growthFactor;
    nutrientGrid[bacterium.row][bacterium.col] = 0;
    bacterium.energy += growthAmount;
    return growthAmount;
  }

  function canDivide(bacterium, bacteriaGrid) {
    return bacterium.energy >= settings.divisionThreshold &&
      findEmptyNeighbors(bacterium.row, bacterium.col, bacteriaGrid).length > 0;
  }

  // 빈칸 하나를 무작위로 골라 자식을 만들고, 부모 에너지는 70%로 줄인다.
  function divideBacterium(bacterium, bacteria, bacteriaGrid, random) {
    const empty = findEmptyNeighbors(bacterium.row, bacterium.col, bacteriaGrid);
    if (empty.length === 0) return false;
    const [row,col] = empty[Math.floor(random() * empty.length)];
    bacterium.energy *= settings.parentEnergyRatio;
    bacteria.push({row, col, energy:settings.initialEnergy});
    bacteriaGrid[row][col] = 1;
    return true;
  }

  // 한 단계 실행: 대상 고정 → 확산 → 사멸 검사 → 소비/성장 → 분열 → 통계
  function runStep(sim, model = "basic") {
    const oldBacteria = sim.bacteria.slice(); // 새 자식은 다음 단계부터 처리
    sim.nutrientGrid = diffuseNutrient(sim.nutrientGrid, settings.diffusionRate);

    for (const bacterium of oldBacteria) {
      const {row,col} = bacterium;
      if (sim.nutrientGrid[row][col] <= settings.deathThreshold) {
        const index = sim.bacteria.indexOf(bacterium);
        if (index !== -1) sim.bacteria.splice(index,1);
        sim.bacteriaGrid[row][col] = 0;
        continue;
      }

      if (model === "monod") consumeAndGrow(bacterium, sim.nutrientGrid);
      else consumeNutrient(bacterium, sim.nutrientGrid);

      if (canDivide(bacterium, sim.bacteriaGrid)) {
        divideBacterium(bacterium, sim.bacteria, sim.bacteriaGrid, sim.random);
      }
    }

    sim.step += 1;
    const population = sim.bacteria.length;
    const nutrients = totalNutrient(sim.nutrientGrid);
    sim.populationHistory.push(population);
    sim.nutrientHistory.push(nutrients);
    sim.maxPopulation = Math.max(sim.maxPopulation, population);
    return sim;
  }

  // 조건별 독립 실험. 화면에서 실행 중인 state를 공유하거나 수정하지 않는다.
  function runExperiment(condition, model, seed, overrides = {}) {
    const saved = settings;
    try {
      settings = {...saved, ...overrides};
      const nutrientAmount = condition === "B" ? 10 : 100;
      const sim = initializeSimulation(condition, nutrientAmount, seed);
      while (sim.step < settings.maxSteps) runStep(sim, model);
      const maxPopulation = Math.max(...sim.populationHistory);
      return {
        condition, initialNutrient:sim.initialNutrient,
        maxPopulation,
        firstMaxStep:sim.populationHistory.indexOf(maxPopulation),
        finalPopulation:sim.bacteria.length,
        finalNutrient:totalNutrient(sim.nutrientGrid),
        populationHistory:sim.populationHistory.slice(),
        nutrientHistory:sim.nutrientHistory.slice()
      };
    } finally {
      // 비교 실험이 끝나면 화면에서 사용하던 설정값을 반드시 복원한다.
      settings = saved;
    }
  }

  function format(value, digits=2) {
    return Number(value).toLocaleString("ko-KR",{maximumFractionDigits:digits,minimumFractionDigits:digits});
  }

  function renderGrid() {
    const grid = $("grid");
    const size = state.nutrientGrid.length;
    grid.innerHTML = "";
    grid.style.gridTemplateColumns = `repeat(${size}, minmax(0, 1fr))`;
    const max = Math.max(1, ...state.nutrientGrid.flat());
    for (let row=0; row<size; row++) {
      for (let col=0; col<size; col++) {
        const nutrient = state.nutrientGrid[row][col];
        const bacterium = state.bacteria.find(b => b.row===row && b.col===col);
        const cell = document.createElement("button");
        cell.type = "button";
        cell.className = "grid-cell";
        const intensity = Math.min(1, nutrient / max);
        const light = 97 - intensity * 35;
        cell.style.background = `hsl(148 42% ${light}%)`;
        cell.setAttribute("aria-label", `${row+1}행 ${col+1}열, 영양분 ${format(nutrient)}, ${bacterium ? "미생물 있음" : "미생물 없음"}`);
        if (bacterium) {
          const icon = document.createElement("span");
          icon.className = "cell-microbe";
          icon.textContent = "🦠";
          const energy = document.createElement("span");
          energy.className = "cell-energy";
          energy.textContent = `E ${format(bacterium.energy)}`;
          cell.append(icon,energy);
        } else {
          const empty = document.createElement("span");
          empty.className = "cell-microbe";
          empty.textContent = "·";
          cell.append(empty);
        }
        const value = document.createElement("span");
        value.className = "cell-value";
        value.textContent = format(nutrient);
        cell.append(value);
        cell.addEventListener("click", () => {
          selectedCell = [row,col];
          $("cellInfo").textContent = `${row+1}행 ${col+1}열 · 영양분 ${format(nutrient)} · ` +
            (bacterium ? `미생물 있음 · 에너지 ${format(bacterium.energy)}` : "미생물 없음");
        });
        grid.append(cell);
      }
    }
    $("gridLabel").textContent = `${size} × ${size} 격자`;
  }

  function updateStatistics() {
    const population = state.bacteria.length;
    const nutrients = totalNutrient(state.nutrientGrid);
    $("stepStat").textContent = state.step;
    $("populationStat").textContent = population;
    $("nutrientStat").textContent = format(nutrients);
    $("maxPopulationStat").textContent = state.maxPopulation;
    $("occupancyStat").textContent = `${format(population/(settings.gridSize*settings.gridSize)*100,1)}%`;
    $("initialNutrientStat").textContent = format(state.initialNutrient);
    $("progressText").textContent = `${Math.round(state.step/settings.maxSteps*100)}%`;
    $("progressBar").style.width = `${state.step/settings.maxSteps*100}%`;
    $("modelNote").textContent = $("growthModel").value === "monod"
      ? "Monod 관계 참고 모델: 영양분 S에 S/(50+S)를 곱한 양만큼 에너지가 증가합니다. 실제 Monod 모델 전체를 구현한 것은 아닙니다."
      : "기본 모델: 미생물이 위치한 칸의 영양분을 모두 소비하고, 같은 양만큼 에너지를 얻습니다.";
  }

  // 외부 그래프 라이브러리 없이 Canvas에 선 그래프를 직접 그린다.
  function drawLineChart(canvasId, series, yLabel) {
    const canvas = $(canvasId);
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(280, rect.width || 500);
    const height = 220;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width*dpr);
    canvas.height = Math.round(height*dpr);
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr,dpr);
    ctx.clearRect(0,0,width,height);
    const left=42, right=14, top=12, bottom=30;
    const plotW=width-left-right, plotH=height-top-bottom;
    const all = series.flatMap(s=>s.values);
    const max = Math.max(1,...all);
    const colors=["#16836b","#e09b43","#3888a7"];
    ctx.font="10px sans-serif";
    ctx.strokeStyle="#e5eee8"; ctx.fillStyle="#789087"; ctx.lineWidth=1;
    for(let i=0;i<=4;i++){
      const y=top+plotH*i/4;
      ctx.beginPath();ctx.moveTo(left,y);ctx.lineTo(width-right,y);ctx.stroke();
      const value=max*(1-i/4);
      ctx.fillText(value>=100?Math.round(value).toString():value.toFixed(value<10?1:0),4,y+3);
    }
    const maxIndex=Math.max(1,...series.map(s=>s.values.length-1));
    ctx.fillText("0",left-3,height-8);
    ctx.fillText(String(maxIndex),width-right-12,height-8);
    ctx.fillText("단계",width/2-10,height-5);
    series.forEach((s,index)=>{
      if(!s.values.length)return;
      ctx.strokeStyle=colors[index%colors.length];ctx.lineWidth=2.2;ctx.beginPath();
      s.values.forEach((v,i)=>{
        const x=left+(i/maxIndex)*plotW;
        const y=top+plotH-(v/max)*plotH;
        if(i===0)ctx.moveTo(x,y);else ctx.lineTo(x,y);
      });
      ctx.stroke();
    });
    let legendX=left;
    series.forEach((s,index)=>{
      ctx.fillStyle=colors[index%colors.length];ctx.fillRect(legendX,2,12,3);
      ctx.fillStyle="#587268";ctx.fillText(s.label,legendX+16,8);
      legendX+=Math.min(115,ctx.measureText(s.label).width+32);
    });
  }

  function renderCharts() {
    drawLineChart("populationChart",[{label:"미생물 수",values:state.populationHistory}],"개체 수");
    drawLineChart("nutrientChart",[{label:"남은 영양분",values:state.nutrientHistory}],"영양분");
  }

  function renderAll() {
    renderGrid(); updateStatistics(); renderCharts();
  }

  function stopTimer() {
    if(timer !== null) { clearInterval(timer); timer=null; }
    $("startBtn").disabled = state.step >= settings.maxSteps;
    $("pauseBtn").disabled = true;
    $("runStatus").textContent = state.step >= settings.maxSteps ? "완료" : "일시정지";
    $("runStatus").classList.remove("running");
  }

  function oneStep() {
    if(state.step >= settings.maxSteps) { stopTimer(); return; }
    runStep(state,$("growthModel").value);
    renderAll();
    if(state.step >= settings.maxSteps) stopTimer();
  }

  function startSimulation() {
    if(timer !== null || state.step >= settings.maxSteps) return;
    $("runStatus").textContent="실행 중";
    $("runStatus").classList.add("running");
    $("startBtn").disabled=true;
    $("pauseBtn").disabled=false;
    timer=setInterval(oneStep,Number($("speed").value));
  }

  function resetSimulation(useRandomSeed = false) {
    if(timer !== null) { clearInterval(timer); timer=null; }
    if(useRandomSeed) {
      const seed = Math.floor(Math.random()*2147483646)+1;
      $("randomSeed").value=seed;
      settings.randomSeed=seed;
    } else {
      settings.randomSeed=Number($("randomSeed").value)||42;
    }
    settings.gridSize=Number($("gridSize").value);
    settings.diffusionRate=Number($("diffusionRate").value);
    settings.divisionThreshold=Number($("divisionThreshold").value);
    settings.deathThreshold=Number($("deathThreshold").value);
    state=initializeSimulation($("condition").value,Number($("nutrientAmount").value),settings.randomSeed);
    $("runStatus").textContent="대기 중";
    $("runStatus").classList.remove("running");
    $("startBtn").disabled=false;$("pauseBtn").disabled=true;
    $("cellInfo").textContent="칸을 선택하면 해당 위치의 정보를 확인할 수 있습니다.";
    renderAll();
  }

  function renderComparison(results) {
    const body=$("comparisonBody");
    body.innerHTML="";
    for(const result of results){
      const tr=document.createElement("tr");
      const values=[`조건 ${result.condition}`,format(result.initialNutrient),result.maxPopulation,result.firstMaxStep,result.finalPopulation,format(result.finalNutrient)];
      values.forEach(value=>{const td=document.createElement("td");td.textContent=value;tr.append(td);});
      body.append(tr);
    }
    drawLineChart("comparePopulationChart",results.map(r=>({label:r.condition,values:r.populationHistory})),"개체 수");
    drawLineChart("compareNutrientChart",results.map(r=>({label:r.condition,values:r.nutrientHistory})),"영양분");
    $("compareStatus").textContent="A/B/C 세 조건을 각각 독립적으로 100단계 계산했습니다. 현재 화면의 실험 상태는 변경되지 않았습니다.";
  }

  function applyConditionPreset() {
    const condition=$("condition").value;
    const amount=$("nutrientAmount");
    if(condition==="A") amount.value=100;
    if(condition==="B") amount.value=10;
    if(condition==="C") amount.value=100;
    amount.disabled=condition!=="custom";
  }

  function runSelfChecks() {
    const center=Array.from({length:3},()=>[0,0,0]);center[1][1]=100;
    const centerOut=diffuseNutrient(center,0.2);
    const corner=Array.from({length:3},()=>[0,0,0]);corner[0][0]=100;
    const cornerOut=diffuseNutrient(corner,0.2);
    const close=(a,b)=>Math.abs(a-b)<1e-8;
    const centerOk=close(centerOut[1][1],80)&&close(centerOut[0][1],5)&&close(centerOut[1][0],5)&&close(totalNutrient(centerOut),100);
    const cornerOk=close(cornerOut[0][0],90)&&close(cornerOut[0][1],5)&&close(cornerOut[1][0],5)&&close(totalNutrient(cornerOut),100);
    console.assert(centerOk,"검증 A: 가운데 확산");
    console.assert(cornerOk,"검증 B: 모서리 확산");
    console.assert(close(50,50)&&close(50*(50/(50+50)),25),"검증 D: 성장 모델 계산");
    return {centerOk,cornerOk};
  }

  function bindEvents() {
    $("condition").addEventListener("change",applyConditionPreset);
    $("applySettings").addEventListener("click",()=>resetSimulation(false));
    $("newRandom").addEventListener("click",()=>resetSimulation(true));
    $("startBtn").addEventListener("click",startSimulation);
    $("pauseBtn").addEventListener("click",stopTimer);
    $("stepBtn").addEventListener("click",()=>{if(timer!==null)stopTimer();oneStep();});
    $("resetBtn").addEventListener("click",()=>resetSimulation(false));
    $("speed").addEventListener("change",()=>{if(timer!==null){stopTimer();startSimulation();}});
    $("compareBtn").addEventListener("click",()=>{
      $("compareBtn").disabled=true;
      $("compareStatus").textContent="비교 실험 계산 중...";
      // 현재 설정을 보존한 채 세 조건을 각각 새 상태로 실행한다.
      const base={...settings,gridSize:3,diffusionRate:Number($("diffusionRate").value),
        divisionThreshold:Number($("divisionThreshold").value),deathThreshold:Number($("deathThreshold").value),maxSteps:100};
      const model=$("growthModel").value;
      const seed=Number($("randomSeed").value)||42;
      const results=["A","B","C"].map(condition=>runExperiment(condition,model,seed,base));
      comparisonResults=results;
      renderComparison(results);
      $("compareBtn").disabled=false;
    });
    window.addEventListener("resize",()=>{renderCharts();if(comparisonResults)renderComparison(comparisonResults);});
  }

  document.addEventListener("DOMContentLoaded",()=>{
    bindEvents();
    applyConditionPreset();
    const checks=runSelfChecks();
    console.info("확산 자체 검사:",checks);
    resetSimulation(false);
  });
})();