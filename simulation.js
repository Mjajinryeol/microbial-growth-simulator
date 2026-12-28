"use strict";

/*
 * 1~11회차 Python 모델을 옮긴 교육용 미생물 시뮬레이터.
 * 앞부분은 계산 알고리즘만, 뒷부분은 브라우저 화면 처리만 담당한다.
 * 모든 양은 가정값이며, 단위 step은 실제 시간이 아니다.
 */

// 11회차 기본 설정값. KS와 부모 에너지 비율은 모델의 고정 가정이다.
const MAX_STEPS = 100;
const KS = 50;
const PARENT_ENERGY_RATIO = 0.7;
const DIRECTIONS = [[-1, 0], [1, 0], [0, -1], [0, 1]];
const DEFAULT_CONFIG = Object.freeze({
  preset: "A", model: "basic", size: 3, nutrient: 100,
  threshold: 50, diffusion: 0.2, death: 0.01, seed: 42
});
const PRESET_AMOUNTS = { A: 100, B: 10, C: 100 };
const PRESET_NAMES = { A: "A · 균등 풍부", B: "B · 균등 부족", C: "C · 위쪽 집중" };
const MODEL_NAMES = { basic: "기본 모델", monod: "Monod 관계 기반" };
const SERIES_COLORS = ["#167758", "#d18a24", "#347bb5"];

// ----- 난수 생성: 같은 시드로 결과를 다시 얻기 위한 보조 기능 -----
// Python random.Random(32비트 정수 seed)과 같은 MT19937 시드 초기화 및
// random.choice의 정수 선택 방식을 사용한다. 핵심 생물 모델과는 별개이다.
class SeededRandom {
  constructor(seed) {
    this.mt = new Uint32Array(624);
    this.index = 624;
    this.mt[0] = 19650218;
    for (let i = 1; i < 624; i++) {
      const prev = this.mt[i - 1];
      this.mt[i] = (Math.imul(1812433253, prev ^ (prev >>> 30)) + i) >>> 0;
    }
    let i = 1;
    // CPython의 정수 시드는 32비트 단위 배열로 초기화된다.
    for (let k = 624; k > 0; k--) {
      const prev = this.mt[i - 1];
      this.mt[i] = ((this.mt[i] ^ Math.imul(prev ^ (prev >>> 30), 1664525)) + (seed >>> 0)) >>> 0;
      if (++i >= 624) { this.mt[0] = this.mt[623]; i = 1; }
    }
    for (let k = 623; k > 0; k--) {
      const prev = this.mt[i - 1];
      this.mt[i] = ((this.mt[i] ^ Math.imul(prev ^ (prev >>> 30), 1566083941)) - i) >>> 0;
      if (++i >= 624) { this.mt[0] = this.mt[623]; i = 1; }
    }
    this.mt[0] = 0x80000000;
  }
  nextUint32() {
    if (this.index >= 624) {
      for (let i = 0; i < 624; i++) {
        const y = (this.mt[i] & 0x80000000) | (this.mt[(i + 1) % 624] & 0x7fffffff);
        this.mt[i] = (this.mt[(i + 397) % 624] ^ (y >>> 1) ^ ((y & 1) ? 0x9908b0df : 0)) >>> 0;
      }
      this.index = 0;
    }
    let y = this.mt[this.index++];
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    y ^= y >>> 18;
    return y >>> 0;
  }
  choice(items) {
    if (items.length === 0) throw new Error("빈 목록에서 선택할 수 없습니다.");
    // Python random.choice처럼 가능한 범위를 넘는 숫자는 다시 뽑는다.
    const bits = Math.floor(Math.log2(items.length)) + 1;
    let index;
    do { index = this.nextUint32() >>> (32 - bits); } while (index >= items.length);
    return items[index];
  }
}

// ----- Python의 계산 함수에 대응하는 핵심 알고리즘 -----

function makeGrid(size, value = 0) {
  // 각 행을 별도로 생성해야 한 행을 바꿔도 다른 행이 바뀌지 않는다.
  return Array.from({ length: size }, () => Array(size).fill(value));
}
function sumGrid(grid) {
  return grid.reduce((total, row) => total + row.reduce((sum, value) => sum + value, 0), 0);
}
function inBounds(grid, row, col) {
  return row >= 0 && row < grid.length && col >= 0 && col < grid[row].length;
}

// initialize_bacteria + 초기 영양분 격자 설정
// 입력: 실험 설정 / 반환: 독립적인 미생물 목록, 격자, 난수, 기록을 가진 상태
function initializeSimulation(config = DEFAULT_CONFIG) {
  const settings = { ...DEFAULT_CONFIG, ...config };
  const size = settings.size;
  const bacteriaGrid = makeGrid(size);
  const nutrientGrid = makeGrid(size, settings.preset === "C" ? 0 : settings.nutrient);
  // 조건 C의 총량을 균등 조건과 같게 유지: 한 행에 size배의 영양분 배치.
  if (settings.preset === "C") nutrientGrid[0].fill(size * settings.nutrient);
  // 홀수 크기는 정중앙, 짝수 크기는 중앙 네 칸 중 오른쪽 아래 칸.
  const middle = Math.floor(size / 2);
  const bacteria = [{ row: middle, col: middle, energy: 0 }];
  bacteriaGrid[middle][middle] = 1;
  const initialTotal = sumGrid(nutrientGrid);
  return {
    config: settings, bacteriaGrid, nutrientGrid, bacteria,
    rng: new SeededRandom(settings.seed), step: 0,
    initialTotal, colorMax: Math.max(1, ...nutrientGrid.flat()),
    populationHistory: [1], nutrientHistory: [initialTotal],
    peak: 1, peakStep: 0, last: { births: 0, deaths: 0, consumed: 0 }
  };
}

// find_empty_neighbors: 현재 좌표에서 상하좌우 빈 칸만 찾아 좌표 배열로 반환.
function findEmptyNeighbors(row, col, bacteriaGrid) {
  const empty = [];
  for (const [dr, dc] of DIRECTIONS) {
    const r = row + dr;
    const c = col + dc;
    // 범위를 검사한 뒤 접근한다. 0은 빈 칸이다.
    if (inBounds(bacteriaGrid, r, c) && bacteriaGrid[r][c] === 0) {
      empty.push([r, c]);
    }
  }
  return empty;
}

// diffuse_nutrient: 현재 격자를 읽고 별도의 다음 격자에 확산 결과를 계산.
function diffuseNutrient(current, rate) {
  const next = current.map(row => row.map(() => 0));
  for (let row = 0; row < current.length; row++) {
    for (let col = 0; col < current[row].length; col++) {
      const amount = current[row][col];
      const moved = amount * rate;
      const each = moved / 4;
      // 원래 칸에 이동하지 않는 몫을 남긴다.
      next[row][col] += amount - moved;
      for (const [dr, dc] of DIRECTIONS) {
        const r = row + dr, c = col + dc;
        if (inBounds(current, r, c)) next[r][c] += each;
        // 닫힌 경계: 격자 밖으로 향하는 영양분은 원래 칸에 보존한다.
        else next[row][col] += each;
      }
    }
  }
  return next; // 모든 행과 열의 계산이 끝난 후 반환한다.
}

// consume_nutrient: 기본 모델은 현재 칸의 영양분을 전부 소비한다.
function consumeNutrient(bacterium, nutrientGrid) {
  const { row, col } = bacterium;
  const consumed = nutrientGrid[row][col];
  nutrientGrid[row][col] = 0;
  bacterium.energy += consumed;
  return consumed;
}
// 9회차 Monod 관계 기반 성장 효과. KS=50은 실제 측정값이 아닌 가정값.
function calculateGrowthFactor(nutrient) {
  return nutrient / (KS + nutrient);
}
// 같은 양을 소비하되 기본 모델과 달리 에너지 증가량에 성장 비율을 곱한다.
function consumeAndGrow(bacterium, nutrientGrid) {
  const { row, col } = bacterium;
  const consumed = nutrientGrid[row][col];
  bacterium.energy += consumed * calculateGrowthFactor(consumed);
  nutrientGrid[row][col] = 0;
  return consumed;
}

// can_divide: 에너지 기준과 빈 공간 조건이 모두 충족되는지 확인.
function canDivide(bacterium, bacteriaGrid, threshold) {
  return bacterium.energy >= threshold &&
    findEmptyNeighbors(bacterium.row, bacterium.col, bacteriaGrid).length > 0;
}
// divide_bacterium: 무작위 빈 칸에 자식을 생성하고 부모 에너지의 70%를 유지.
function divideBacterium(bacterium, bacteria, bacteriaGrid, rng) {
  const empty = findEmptyNeighbors(bacterium.row, bacterium.col, bacteriaGrid);
  if (!empty.length) return false;
  const [row, col] = rng.choice(empty);
  const child = { row, col, energy: 0 };
  bacterium.energy *= PARENT_ENERGY_RATIO;
  bacteria.push(child);
  bacteriaGrid[row][col] = 1;
  return true;
}

// run_step: 한 단계의 실제 생물학적 모델 계산.
// Python bacteria[:]처럼 목록만 얕게 복사하여 이번 단계의 처리 대상을 고정한다.
function runStep(state) {
  if (state.step >= MAX_STEPS) return state;
  const { config, bacteria, bacteriaGrid, rng } = state;
  const oldBacteria = bacteria.slice();
  const last = { births: 0, deaths: 0, consumed: 0 };

  // 1. 전체 영양분 확산을 먼저 완료한다.
  state.nutrientGrid = diffuseNutrient(state.nutrientGrid, config.diffusion);
  const nutrientGrid = state.nutrientGrid;

  // 2. 원래부터 있던 미생물만 순서대로 검사한다.
  for (const bacterium of oldBacteria) {
    const { row, col } = bacterium;
    // 3. 사멸 조건에 해당하면 목록 및 공간 격자에서 제거한다.
    if (nutrientGrid[row][col] <= config.death) {
      bacteria.splice(bacteria.indexOf(bacterium), 1);
      bacteriaGrid[row][col] = 0;
      last.deaths++;
      continue; // 사멸한 개체는 소비·분열을 하지 않는다.
    }
    // 4. 선택한 성장 모델로 영양분을 소비하고 에너지를 얻는다.
    last.consumed += config.model === "monod"
      ? consumeAndGrow(bacterium, nutrientGrid)
      : consumeNutrient(bacterium, nutrientGrid);
    // 5. 조건을 만족하면 분열한다. 새 개체는 oldBacteria에 없으므로 다음 단계부터 처리된다.
    if (canDivide(bacterium, bacteriaGrid, config.threshold)) {
      if (divideBacterium(bacterium, bacteria, bacteriaGrid, rng)) last.births++;
    }
  }

  // 6. 현재 단계와 통계를 기록한다. 기록 0번은 초기 상태이다.
  state.step++;
  state.last = last;
  const population = bacteria.length;
  state.populationHistory.push(population);
  state.nutrientHistory.push(sumGrid(nutrientGrid));
  if (population > state.peak) {
    state.peak = population;
    state.peakStep = state.step;
  }
  return state;
}

// run_experiment: 매번 초기 상태, 난수, 기록을 새로 만들어 독립 실행한다.
// 화면의 진행 중인 실험과 데이터를 공유하지 않는다.
function runExperiment(config = DEFAULT_CONFIG) {
  const state = initializeSimulation(config);
  for (let i = 0; i < MAX_STEPS; i++) runStep(state);
  return state;
}

function getSummary(state) {
  return {
    initial: state.initialTotal, peak: state.peak, peakStep: state.peakStep,
    final: state.bacteria.length, remaining: state.nutrientHistory.at(-1)
  };
}

// ----- 독립 검증 함수: 입력과 예상 답을 비교하여 오류를 확인한다. -----
function runVerification() {
  const almost = (a, b) => Math.abs(a - b) <= 1e-8 * Math.max(1, Math.abs(a), Math.abs(b));
  const equals = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const results = [];
  function check(title, test) {
    try { results.push({ title, ok: Boolean(test()) }); }
    catch (error) { results.push({ title, ok: false, detail: error.message }); }
  }
  check("중앙 확산: 80 + 주변 5씩, 총량 100 보존", () => {
    const input = [[0,0,0],[0,100,0],[0,0,0]];
    const next = diffuseNutrient(input, 0.2);
    return equals(next, [[0,5,0],[5,80,5],[0,5,0]]) &&
      sumGrid(next) === 100 && input[1][1] === 100;
  });
  check("모서리 확산: 90 + 주변 5씩, 총량 100 보존", () => {
    const next = diffuseNutrient([[100,0,0],[0,0,0],[0,0,0]], 0.2);
    return equals(next, [[90,5,0],[5,0,0],[0,0,0]]) && sumGrid(next) === 100;
  });
  check("A 첫 단계: 개체 2, 영양분 800, 부모 에너지 70, 자식 0", () => {
    const state = runStep(initializeSimulation());
    return state.bacteria.length === 2 && almost(sumGrid(state.nutrientGrid), 800) &&
      almost(state.bacteria[0].energy, 70) && state.bacteria[1].energy === 0 &&
      state.last.births === 1;
  });
  check("영양분 50 소비: 기본 +50, Monod 관계 기반 +25", () => {
    const a = {row:0,col:0,energy:0}, b = {...a}, gridA = [[50]], gridB = [[50]];
    consumeNutrient(a, gridA); consumeAndGrow(b, gridB);
    return a.energy === 50 && b.energy === 25 && gridA[0][0] === 0 && gridB[0][0] === 0;
  });
  check("사멸 및 경계 검사: 영양분 0에서 제거, 모서리 후보 2개", () => {
    const state = runStep(initializeSimulation({nutrient:0}));
    return state.bacteria.length === 0 && sumGrid(state.bacteriaGrid) === 0 &&
      equals(findEmptyNeighbors(0,0,makeGrid(3)), [[1,0],[0,1]]);
  });
  check("모든 조건·모델·격자에서 음수 없음, 공간 중복 없음, 미생물 목록 일치", () => {
    for (const size of [3,10,20]) for (const preset of ["A","B","C"]) for (const model of ["basic","monod"]) {
      const s = initializeSimulation({size, preset, model, nutrient:PRESET_AMOUNTS[preset]});
      for (let i=0;i<MAX_STEPS;i++) {
        runStep(s);
        const unique = new Set(s.bacteria.map(b => b.row + "," + b.col));
        if (unique.size !== s.bacteria.length || sumGrid(s.bacteriaGrid) !== s.bacteria.length ||
          s.bacteria.some(b=>!inBounds(s.bacteriaGrid,b.row,b.col) || s.bacteriaGrid[b.row][b.col]!==1 || b.energy<0 || !Number.isFinite(b.energy)) ||
          s.nutrientGrid.flat().some(n=>n<0 || !Number.isFinite(n)) ||
          s.nutrientHistory.at(-1)>s.nutrientHistory.at(-2)+1e-7) return false;
      }
      if (s.populationHistory.length!==101 || s.nutrientHistory.length!==101) return false;
    }
    return true;
  });
  check("독립 실행 및 시드 재현: 초기화 기록 1개, 서로 다른 상태, 동일 시드 동일 결과", () => {
    const a=runExperiment(), b=runExperiment(), c=initializeSimulation();
    return equals(a.populationHistory,b.populationHistory) && equals(a.nutrientHistory,b.nutrientHistory) &&
      a.bacteriaGrid!==b.bacteriaGrid && c.step===0 && c.populationHistory.length===1 &&
      runStep(a).step===MAX_STEPS && c.bacteria.length===1 && sumGrid(c.nutrientGrid)===900;
  });
  check("11회차 Python 기준값 재현: A/B/C 최대·최종 개체 수", () => {
    const out=["A","B","C"].map(preset=>getSummary(runExperiment({preset,nutrient:PRESET_AMOUNTS[preset]})));
    return equals(out.map(s=>[s.initial,s.peak,s.peakStep,s.final]),[[900,9,4,0],[90,3,66,3],[900,7,7,0]]) &&
      almost(out[0].remaining,0) && almost(out[1].remaining,1.7769502486782698) && almost(out[2].remaining,0.2740160399993178);
  });
  return results;
}

// ----- 브라우저 화면: 시뮬레이션 상태를 읽어 표시한다. -----
function mountUI() {
  const $ = id => document.getElementById(id);
  const form = $("settings");
  let state = initializeSimulation();
  let selectedCell = [1, 1];
  let timer = null;
  let compareMode = "conditions";
  let comparison = [];
  let gridSize = 0;
  const formatter = new Intl.NumberFormat("ko-KR", {maximumFractionDigits: 3});
  const format = n => Math.abs(n) > 0 && Math.abs(n) < 0.001 ? n.toExponential(2) : formatter.format(n);
  const display = (id, value) => { $(id).textContent = value; };
  const configInputs = ["model","size","nutrient","threshold","diffusion","death","seed"];

  function selectedPreset() {
    return form.querySelector('input[name="preset"]:checked').value;
  }
  function readSettings() {
    for (const input of form.querySelectorAll("input[type=number]")) {
      if (!input.reportValidity()) throw new Error("숫자 입력 범위를 확인하세요.");
    }
    return {
      preset: selectedPreset(), model: $("model").value, size: Number($("size").value),
      nutrient: Number($("nutrient").value), threshold: Number($("threshold").value),
      diffusion: Number($("diffusion").value), death: Number($("death").value), seed: Number($("seed").value)
    };
  }
  function previewSettings() {
    const base = Number($("nutrient").value), n = Number($("size").value);
    display("diffusionValue", Number($("diffusion").value).toFixed(2));
    display("speedValue", $("speed").value + " 단계/초");
    display("initialPreview", "예상 총량 " + format(base*n*n) + (selectedPreset()==="C" ? " · 위쪽 칸당 "+format(base*n) : ""));
  }
  function markDirty() {
    $("settingsStatus").className = "settings-note dirty";
    display("settingsStatus","입력값이 변경되었습니다. 초기화하거나 새 난수로 실험하면 적용됩니다.");
  }

  function updateInspector() {
    const [r,c] = selectedCell;
    const b = state.bacteria.find(x=>x.row===r && x.col===c);
    display("cellCoord","("+r+", "+c+")");
    display("cellState",b?"미생물 존재":"빈 공간");
    display("cellNutrient",format(state.nutrientGrid[r][c]));
    display("cellEnergy",b?format(b.energy):"—");
  }
  function nutrientColor(value) {
    // 한 실험의 초기 최대 칸 영양분을 색상 기준으로 고정한다.
    const t = Math.min(1, Math.max(0,value/state.colorMax));
    const rgb = [247,251,248].map((n,i)=>Math.round(n+([55,150,102][i]-n)*t));
    return {background:"rgb("+rgb.join(",")+")", text:t>0.72?"#092f20":"#193c31"};
  }
  // 격자 배열의 각 칸을 실제 버튼으로 표시한다. 매 단계 값/색/미생물 표시만 갱신한다.
  function renderGrid() {
    const n=state.config.size, grid=$("grid");
    if (gridSize!==n) {
      gridSize=n;
      grid.replaceChildren();
      grid.style.setProperty("--size",n);
      grid.classList.toggle("dense",n>=10);
      grid.classList.toggle("ultra",n>=20);
      for (let r=0;r<n;r++) for (let c=0;c<n;c++) {
        const cell=document.createElement("button");
        cell.type="button"; cell.className="cell";
        const dot=document.createElement("i"); dot.className="microbe-dot"; dot.setAttribute("aria-hidden","true");
        const amount=document.createElement("span"); amount.className="amount";
        cell.append(dot,amount);
        cell.addEventListener("click",()=>{selectedCell=[r,c];renderGrid();});
        grid.append(cell);
      }
    }
    const lookup = new Map(state.bacteria.map(b=>[b.row*n+b.col,b]));
    for (let r=0;r<n;r++) for (let c=0;c<n;c++) {
      const index=r*n+c, cell=grid.children[index], b=lookup.get(index), value=state.nutrientGrid[r][c];
      const color=nutrientColor(value);
      cell.style.backgroundColor=color.background; cell.style.color=color.text;
      cell.classList.toggle("active", r===selectedCell[0]&&c===selectedCell[1]);
      cell.setAttribute("aria-pressed",String(r===selectedCell[0]&&c===selectedCell[1]));
      cell.children[0].hidden=!b;
      // 20×20에서도 숫자를 제공하며 자세한 수치는 선택한 칸에서 확인한다.
      cell.children[1].textContent=n===20 ? Number(value.toPrecision(2)).toString() : n===10 ? Number(value.toPrecision(3)).toString() : format(value);
      const description="행 "+r+", 열 "+c+", 영양분 "+format(value)+(b?", 미생물 에너지 "+format(b.energy):", 빈 칸");
      cell.title=description; cell.setAttribute("aria-label",description);
    }
    display("gridSubtitle",n+" × "+n+" · "+state.step+"단계");
    display("scaleInfo","색상 기준: 0 ~ "+format(state.colorMax));
    updateInspector();
  }

  function updateStatistics() {
    const {step,bacteria,config,initialTotal,peak,peakStep,last}=state;
    const count=bacteria.length, remaining=state.nutrientHistory.at(-1), capacity=config.size**2;
    $("stepStat").innerHTML=step+"<small> / "+MAX_STEPS+"</small>";
    $("progressFill").style.width=(step/MAX_STEPS*100)+"%";
    display("countStat",format(count));
    display("birthStat","분열 "+last.births+" · 사멸 "+last.deaths);
    display("nutrientStat",format(remaining));
    display("consumedStat","누적 소비 "+format(Math.max(0,initialTotal-remaining)));
    display("peakStat",format(peak)); display("peakStepStat","최초 "+peakStep+"단계");
    display("occupancyStat",(count/capacity*100).toFixed(1)+"%"); display("capacityStat",count+" / "+capacity+"칸");
    display("initialStat",format(initialTotal)); display("appliedStat",PRESET_NAMES[config.preset]+" · "+MODEL_NAMES[config.model]);
    display("appliedSeed","시드 "+config.seed);
    display("stepNote",step===0 ? "초기 미생물 1개를 배치했습니다." : "분열 "+last.births+"개 · 사멸 "+last.deaths+"개 · 영양분 소비 "+format(last.consumed));
    display("endMessage",step===MAX_STEPS?"100단계 실험 완료. 비교 실험 또는 초기화로 다시 탐구할 수 있습니다.":count===0?"미생물이 모두 사멸했습니다. 이후에는 100단계까지 영양분 확산만 계산합니다.":"100단계에서 자동으로 정지합니다.");
    $("runStatus").className="status"+(timer!==null?" running":step===MAX_STEPS?" finished":"");
    display("runStatus",timer!==null?"● 실행 중":step===MAX_STEPS?"● 완료":step===0?"● 준비":"● 일시정지");
    $("startBtn").disabled=timer!==null||step>=MAX_STEPS;
    $("pauseBtn").disabled=timer===null;
    $("stepBtn").disabled=timer!==null||step>=MAX_STEPS;
  }

  // Canvas: 계산한 기록 배열을 점과 선으로 그린다. 예시 데이터 없음.
  function drawChart(canvas, series, kind, minimumMax) {
    const width=Math.round(canvas.clientWidth), height=Math.round(canvas.clientHeight);
    if (width<10||height<10) return;
    const dpr=Math.min(3,window.devicePixelRatio||1);
    canvas.width=Math.round(width*dpr); canvas.height=Math.round(height*dpr);
    const ctx=canvas.getContext("2d"); ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,width,height);
    const left=width<300?45:52, right=13, top=13, bottom=35;
    const w=width-left-right, h=height-top-bottom;
    const maxValue=Math.max(0,...series.flatMap(s=>s.values),minimumMax||0);
    const raw=maxValue/4||1;
    const power=10**Math.floor(Math.log10(raw));
    const unit=kind==="population" ? Math.max(1,Math.ceil(raw)) : ([1,2,2.5,5,10].find(n=>n>=raw/power)||10)*power;
    const yMax=unit*4;
    const x=i=>left+i/MAX_STEPS*w, y=v=>top+h-(v/yMax)*h;
    ctx.font="11px system-ui, sans-serif";
    ctx.lineWidth=1; ctx.strokeStyle="#e0ebe4"; ctx.fillStyle="#5a7569";
    ctx.textBaseline="middle"; ctx.textAlign="right";
    for(let i=0;i<=4;i++){
      const value=unit*i, yy=y(value);
      ctx.beginPath();ctx.moveTo(left,yy);ctx.lineTo(left+w,yy);ctx.stroke();
      const label=value>=10000 ? (value/1000).toLocaleString("ko-KR",{maximumFractionDigits:1})+"k" : format(value);
      ctx.fillText(label,left-7,yy);
    }
    ctx.textAlign="center";ctx.textBaseline="top";
    for(let i=0;i<=MAX_STEPS;i+=20){
      const xx=x(i);
      ctx.strokeStyle="#e8efe9";ctx.beginPath();ctx.moveTo(xx,top);ctx.lineTo(xx,top+h);ctx.stroke();
      ctx.fillStyle="#5a7569";ctx.fillText(String(i),xx,top+h+7);
    }
    ctx.fillText("단계 (step)",left+w/2,height-12);
    ctx.save();ctx.beginPath();ctx.rect(left-2,top-3,w+4,h+6);ctx.clip();
    for (const s of series) {
      ctx.strokeStyle=s.color;ctx.fillStyle=s.color;ctx.lineWidth=2.2;ctx.lineJoin="round";
      ctx.setLineDash(s.dash||[]);ctx.beginPath();
      s.values.forEach((v,i)=>i===0?ctx.moveTo(x(i),y(v)):ctx.lineTo(x(i),y(v)));ctx.stroke();
      ctx.setLineDash([]);
      const len=s.values.length;
      if(len){ctx.beginPath();ctx.arc(x(len-1),y(s.values[len-1]),3,0,Math.PI*2);ctx.fill();}
    }
    ctx.restore();
  }
  function renderCharts() {
    const population=[{values:state.populationHistory,color:SERIES_COLORS[0]}];
    const nutrient=[{values:state.nutrientHistory,color:SERIES_COLORS[0]}];
    drawChart($("populationChart"),population,"population",state.config.size**2);
    drawChart($("nutrientChart"),nutrient,"nutrient",state.initialTotal);
  }
  function renderComparisonCharts() {
    if(!comparison.length)return;
    const series=key=>comparison.map(({state:s,color,dash})=>({values:s[key],color,dash}));
    drawChart($("comparisonPopulation"),series("populationHistory"),"population",0);
    drawChart($("comparisonNutrient"),series("nutrientHistory"),"nutrient",0);
  }
  function renderAll() { renderGrid(); updateStatistics(); renderCharts(); }
  function pause() {
    if(timer!==null){clearInterval(timer);timer=null;}
    updateStatistics();
  }
  function tick() {
    runStep(state);
    if(state.step>=MAX_STEPS) pause();
    renderAll();
  }
  function start() {
    if(timer!==null||state.step>=MAX_STEPS)return;
    timer=setInterval(tick,1000/Number($("speed").value));
    updateStatistics();
  }
  // 초기화 시 입력 설정을 적용하고 모든 상태 및 기록을 새로 생성한다.
  function resetSimulation() {
    let config;
    try { config=readSettings(); }
    catch(e){$("settingsStatus").className="settings-note error";display("settingsStatus",e.message);return false;}
    pause();
    state=initializeSimulation(config);
    selectedCell=[Math.floor(config.size/2),Math.floor(config.size/2)];
    $("settingsStatus").className="settings-note";
    display("settingsStatus","현재 입력값으로 초기화했습니다.");
    previewSettings();renderAll();runComparison();
    return true;
  }

  // 비교는 현재 화면과 무관한 독립 상태를 사용한다.
  // A/B/C 모드는 기존 11회차 표준 영양분 조건(100,10,100)을 고정한다.
  function runComparison() {
    const base={...state.config};
    const variants=compareMode==="conditions"?
      ["A","B","C"].map((preset,i)=>({config:{...base,preset,nutrient:PRESET_AMOUNTS[preset]},name:PRESET_NAMES[preset],color:SERIES_COLORS[i],dash:i===1?[6,3]:i===2?[2,3]:[]})):
      ["basic","monod"].map((model,i)=>({config:{...base,model},name:MODEL_NAMES[model],color:SERIES_COLORS[i===0?0:2],dash:i===1?[5,3]:[]}));
    comparison=variants.map(v=>({...v,state:runExperiment(v.config)}));
    display("compareInfo",compareMode==="conditions"?"A/B/C는 표준 초기 영양분(100 / 10 / 100)을 사용합니다. 적용된 나머지 설정을 동일하게 유지합니다.":"현재 적용된 영양분 조건을 그대로 사용하고, 에너지 계산 방식만 다르게 실험합니다.");
    display("compareMeta",base.size+"×"+base.size+" · 시드 "+base.seed+" · 확산 "+base.diffusion+" · 분열 기준 "+base.threshold+" · 사멸 기준 "+base.death+(compareMode==="conditions"?" · "+MODEL_NAMES[base.model]:" · "+PRESET_NAMES[base.preset]));
    const legend=$("compareLegend"), tbody=$("compareTable");legend.replaceChildren();tbody.replaceChildren();
    for(const entry of comparison){
      const label=document.createElement("span"),swatch=document.createElement("i");
      swatch.style.setProperty("--series",entry.color); label.append(swatch,document.createTextNode(entry.name));legend.append(label);
      const {initial,peak,peakStep,final,remaining}=getSummary(entry.state);
      const tr=document.createElement("tr");
      for(const value of [entry.name,format(initial),format(peak),format(peakStep),format(final),format(remaining)]){
        const td=document.createElement("td");td.textContent=value;tr.append(td);
      }
      tbody.append(tr);
    }
    const detail=comparison.map(e=>e.name+" 최대 "+e.state.peak+"개("+e.state.peakStep+"단계)").join(" / ");
    display("compareConclusion","이번 시드의 계산 결과: "+detail+". 다른 시드에서는 달라질 수 있습니다.");
    renderComparisonCharts();
  }
  function setCompareMode(mode) {
    compareMode=mode;
    for(const [id,m] of [["compareConditions","conditions"],["compareModels","models"]]){
      $(id).classList.toggle("selected",mode===m);$(id).setAttribute("aria-pressed",String(mode===m));
    }
    runComparison();
  }

  form.addEventListener("submit",event=>event.preventDefault());
  form.querySelectorAll('input[name="preset"]').forEach(input=>input.addEventListener("change",()=>{
    $("nutrient").value=PRESET_AMOUNTS[selectedPreset()];previewSettings();markDirty();
  }));
  configInputs.forEach(id=>$(id).addEventListener("input",()=>{previewSettings();markDirty();}));
  $("speed").addEventListener("input",()=>{
    previewSettings();if(timer!==null){pause();start();}
  });
  $("applyBtn").addEventListener("click",resetSimulation);
  $("startBtn").addEventListener("click",start);
  $("stepBtn").addEventListener("click",()=>{if(timer===null&&state.step<MAX_STEPS)tick();});
  $("pauseBtn").addEventListener("click",pause);
  $("resetBtn").addEventListener("click",resetSimulation);
  $("newSeedBtn").addEventListener("click",()=>{
    // 시드 자체만 새로 뽑고, 실제 모델에서는 시드 기반 난수 생성기를 사용한다.
    const values=new Uint32Array(1);
    let seed = window.crypto?.getRandomValues ? window.crypto.getRandomValues(values)[0] : Math.floor(Math.random()*2**32);
    if(seed===Number($("seed").value))seed=(seed+1)>>>0;
    $("seed").value=seed;
    if(resetSimulation())start();
  });
  $("compareBtn").addEventListener("click",runComparison);
  $("compareConditions").addEventListener("click",()=>setCompareMode("conditions"));
  $("compareModels").addEventListener("click",()=>setCompareMode("models"));
  $("verifyBtn").addEventListener("click",()=>{
    const list=$("verifyResults");list.replaceChildren();
    for(const result of runVerification()){
      const item=document.createElement("li");item.className=result.ok?"":"fail";item.textContent=(result.ok?"✓ 통과 · ":"✗ 확인 필요 · ")+result.title+(result.detail?" ("+result.detail+")":"");list.append(item);
    }
  });
  let resizeFrame;
  window.addEventListener("resize",()=>{cancelAnimationFrame(resizeFrame);resizeFrame=requestAnimationFrame(()=>{renderCharts();renderComparisonCharts();});});
  previewSettings();renderAll();runComparison();
}

// Node.js에서도 계산 함수만 불러와 테스트할 수 있다. 브라우저에서는 화면을 시작한다.
if(typeof module!=="undefined"&&module.exports){
  module.exports={MAX_STEPS,DEFAULT_CONFIG,SeededRandom,initializeSimulation,findEmptyNeighbors,diffuseNutrient,consumeNutrient,calculateGrowthFactor,consumeAndGrow,canDivide,divideBacterium,runStep,runExperiment,getSummary,runVerification,sumGrid};
}
if(typeof document!=="undefined") mountUI();
