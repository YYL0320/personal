// 流式自对齐（M006 §4.2）：整句音节序列已知，音频 10ms 能量帧陆续到达。
//
// 做法：
//   - 代价 = 单音节时长先验偏差 + 能量匹配误差（元音核应有有效能量；双唇 / 鼻音段
//     允许低能量，但受高频差分约束）+ 间隙代价（间隙里有声要罚）
//   - 整句动态规划在「已到达全部音频」上求最小代价，不把提交边界当硬约束
//     （避免为了塞进边界把音节压短）；每层除「完整音节」外还接受「正在说的半截音节」
//     （从某帧一直延伸到已到达音频的末尾），因为流式到达时最后一句音节往往还没说完
//   - 在线提交：只提交路径里「完整音节且结束帧 ≤ 已到达音频末尾 − 前瞻 200ms」的前缀；
//     提交过的边界冻结不回跳，新分片到达只从最后提交边界往后重算
//   - 失败判定：流结束时仍有音节没对齐；或有声的累计时长超过 500ms（另加前瞻宽限）
//     仍没有任何新提交 → failed，由引擎按句降级到频谱兜底。静音与停顿不计入该时长
//
// 间隙（停顿）用前缀和 + 单调队列做滑窗最小值，把「允许停顿（标点不是硬停顿）」
// 压到 O(N·D)，不随停顿长度爆炸。

export function createSelfAligner({ syllables, config }) {
  const frameMs = config.frameMs;
  const lookaheadFrames = Math.round(config.duration.commitLookaheadMs / frameMs);
  const failFrames = Math.round(config.duration.failMs / frameMs);
  const maxGapFrames = Math.max(0, Math.round(config.duration.maxGapMs / frameMs));
  const minDurFrames = Math.max(1, Math.floor(config.duration.minMs / frameMs));
  const maxDurFrames = Math.max(minDurFrames, Math.ceil(config.duration.maxMs / frameMs));
  const [durLo, durHi] = config.selfAlign.durationRange ?? [0.65, 1.45];
  const unplacedPenalty = config.selfAlign.unplacedPenalty ?? 0.12;

  const K = syllables.length;
  const committed = []; // [{index, start, end}] 帧下标，end 为开区间

  let failed = false;
  let failReason = null;
  let lastCost = null;
  let activeSeen = 0;      // 截至已到达帧的活跃帧累计（只增不减）
  let activeAtCommit = 0;  // 最近一次有新提交时的活跃帧累计
  let countedFrames = 0;
  let lastUpdate = { arrivedFrames: 0, limitFrames: 0 };

  const INF = Infinity;

  function durRange(plan) {
    const lo = Math.max(minDurFrames, Math.min(maxDurFrames, Math.floor((plan.priorMs * durLo) / frameMs)));
    const hi = Math.max(lo, Math.min(maxDurFrames, Math.ceil((plan.priorMs * durHi) / frameMs)));
    return [lo, hi];
  }

  function snapshot() {
    return {
      committed: committed.map((c) => ({ ...c })),
      committedCount: committed.length,
      total: K,
      failed,
      failReason,
      done: committed.length >= K,
      cost: lastCost,
    };
  }

  /**
   * @param {Array} frames 归一化帧（含 eff / highNorm / active），整句连续帧数组
   * @param {number} arrivedFrames 当前已到达的总帧数
   * @param {{ended?:boolean}} opts
   */
  function update(frames, arrivedFrames, { ended = false } = {}) {
    const totalFrames = Math.min(arrivedFrames, frames.length);
    const limit = ended ? totalFrames : Math.max(0, totalFrames - lookaheadFrames);
    lastUpdate = { arrivedFrames: totalFrames, limitFrames: limit };

    for (let i = countedFrames; i < totalFrames; i++) {
      if (frames[i]?.active) activeSeen++;
    }
    if (totalFrames > countedFrames) countedFrames = totalFrames;

    if (committed.length < K && !failed) {
      const startFrame = committed.length ? committed[committed.length - 1].end : 0;
      const before = committed.length;
      runDp(frames, startFrame, totalFrames, limit, ended);
      if (committed.length > before) activeAtCommit = activeSeen;
    }

    if (!failed) {
      if (ended) {
        if (committed.length < K) {
          failed = true;
          failReason = 'ended_without_full_alignment';
        }
      } else if (
        committed.length < K
        && activeSeen - activeAtCommit > failFrames + lookaheadFrames
      ) {
        failed = true;
        failReason = 'no_commit_over_500ms';
      }
    }
    return snapshot();
  }

  function runDp(frames, startFrame, totalFrames, limitFrame, ended) {
    const fromIndex = committed.length;
    const M = K - fromIndex;
    const N = totalFrames - startFrame; // 已到达片段帧数（不含末尾边界）
    if (M <= 0 || N < 1) return;

    const eff = new Float64Array(N);
    const preEff = new Float64Array(N + 1);
    const preHigh = new Float64Array(N + 1);
    const preAct = new Float64Array(N + 1);
    const preGap = new Float64Array(N + 1);
    const tailGap = new Float64Array(N + 1); // 结尾之后仍留在已到达音频里、没被任何音节认领的活跃能量
    for (let i = 0; i < N; i++) {
      const f = frames[startFrame + i] ?? { eff: 0, highNorm: 0, active: false };
      const e = f.eff ?? 0;
      eff[i] = e;
      preEff[i + 1] = preEff[i] + e;
      preHigh[i + 1] = preHigh[i] + (f.highNorm ?? 0);
      preAct[i + 1] = preAct[i] + (f.active ? 1 : 0);
      preGap[i + 1] = preGap[i] + config.selfAlign.gapFrameCost + (f.active ? config.selfAlign.loudGapPenalty * e : 0);
    }
    for (let i = N - 1; i >= 0; i--) {
      tailGap[i] = tailGap[i + 1] + (frames[startFrame + i]?.active ? config.selfAlign.loudGapPenalty * eff[i] : 0);
    }
    const maxEffSuffix = new Float64Array(N + 1);
    for (let i = N - 1; i >= 0; i--) {
      maxEffSuffix[i] = Math.max(maxEffSuffix[i + 1], eff[i]);
    }
    // 回溯指针：startAt[j][e] = 音节起点 s；prevEndAt[j][e] = 上一音节结尾 p
    const startAt = Array.from({ length: M }, () => new Int32Array(N + 1).fill(-1));
    const prevEndAt = Array.from({ length: M }, () => new Int32Array(N + 1).fill(-1));
    const bestFromLayers = Array.from({ length: M }, () => new Int32Array(N).fill(-1));

    let dpPrev = new Float64Array(N + 1).fill(INF);
    dpPrev[0] = 0;
    let bestPick = null;
    let bestPickCost = INF;
    const bestStart = new Float64Array(N);
    const dq = new Int32Array(N + 1);

    for (let j = 0; j < M; j++) {
      const plan = syllables[fromIndex + j];
      const [dmin, dmax] = durRange(plan);
      const target = plan.allowsLow ? config.selfAlign.targetEnergy.low : config.selfAlign.targetEnergy.normal;
      const minMean = plan.allowsLow ? config.selfAlign.minMeanEnergy.low : config.selfAlign.minMeanEnergy.normal;
      const minMaxEff = config.selfAlign.minMaxEnergy * (plan.allowsLow ? 0.5 : 1);

      // 1) 滑窗最小值：bestStart[s] = prefGap[s] + min_{p in [s-maxGap, s]} (dpPrev[p] - prefGap[p])
      bestStart.fill(INF);
      bestFromLayers[j].fill(-1);
      let head = 0, tail = 0;
      for (let s = 0; s < N; s++) {
        if (Number.isFinite(dpPrev[s])) {
          const v = dpPrev[s] - preGap[s];
          while (tail > head && dpPrev[dq[tail - 1]] - preGap[dq[tail - 1]] >= v) tail--;
          dq[tail++] = s;
        }
        while (head < tail && dq[head] < s - maxGapFrames) head++;
        if (head < tail) {
          const p = dq[head];
          bestStart[s] = preGap[s] + (dpPrev[p] - preGap[p]);
          bestFromLayers[j][s] = p;
        }
      }

      // 2) 半截音节状态（只在流未结束时）：第 j 个音节从 s 一直延伸到已到达末尾 N
      //    （流式到达时最后一个音节往往还没说完；时长只罚「超出先验」，不罚「还没说够」）
      if (!ended) {
        for (let s = 0; s < N; s++) {
          if (!Number.isFinite(bestStart[s])) continue;
          const len = N - s;
          if (len > dmax) continue; // 太长就不该还是半截
          if (maxEffSuffix[s] < minMaxEff) continue; // 全静音 / 不够响，不能当音节
          const meanEff = (preEff[N] - preEff[s]) / len;
          const meanHigh = (preHigh[N] - preHigh[s]) / len;
          const activeRatio = (preAct[N] - preAct[s]) / len;
          const ec = energyCost(plan, meanEff, meanHigh, activeRatio, target, minMean);
          const overMs = len * frameMs - plan.priorMs;
          const durCost = overMs > 0 ? config.selfAlign.durationWeight * (overMs / plan.priorMs) ** 2 : 0;
          const total = bestStart[s] + config.selfAlign.energyWeight * ec + durCost
            + unplacedPenalty * (M - j - 1);
          if (total < bestPickCost) {
            bestPickCost = total;
            bestPick = { partial: true, j, s, layerCost: bestStart[s] + config.selfAlign.energyWeight * ec + durCost };
          }
        }
      }

      // 3) 完整音节：第 j 个音节落在 [s, e)
      const dpCur = new Float64Array(N + 1).fill(INF);
      for (let s = 0; s < N; s++) {
        if (!Number.isFinite(bestStart[s])) continue;
        const eMin = s + dmin;
        const eMax = Math.min(N, s + dmax);
        if (eMin > eMax) continue;
        let maxEff = 0;
        for (let k = s; k < eMin - 1; k++) if (eff[k] > maxEff) maxEff = eff[k];
        for (let e = eMin; e <= eMax; e++) {
          if (eff[e - 1] > maxEff) maxEff = eff[e - 1];
          if (maxEff < minMaxEff) continue; // 静音段不能当音节
          const len = e - s;
          const meanEff = (preEff[e] - preEff[s]) / len;
          const meanHigh = (preHigh[e] - preHigh[s]) / len;
          const activeRatio = (preAct[e] - preAct[s]) / len;
          const ec = energyCost(plan, meanEff, meanHigh, activeRatio, target, minMean);
          const dev = (len * frameMs - plan.priorMs) / plan.priorMs;
          const cost = bestStart[s] + config.selfAlign.durationWeight * dev * dev + config.selfAlign.energyWeight * ec;
          if (cost < dpCur[e]) {
            dpCur[e] = cost;
            startAt[j][e] = s;
            prevEndAt[j][e] = bestFromLayers[j][s];
          }
        }
      }

      // 完整状态：结尾之后剩下的活跃能量若没人认领要罚（避免提前收尾）
      for (let e = 1; e <= N; e++) {
        const c = dpCur[e];
        if (!Number.isFinite(c)) continue;
        const total = c + tailGap[e] + unplacedPenalty * (M - 1 - j);
        if (total < bestPickCost) {
          bestPickCost = total;
          bestPick = { partial: false, j, e, layerCost: c };
        }
      }
      dpPrev = dpCur;
    }

    if (!bestPick) return;
    lastCost = bestPick.layerCost;

    // 回溯：完整音节前缀（partial 状态再拼上未完成的第 j 个音节，只作参考不提交）
    const path = [];
    const completeFrom = bestPick.partial ? bestPick.j - 1 : bestPick.j;
    let e = bestPick.partial ? bestFromLayers[bestPick.j][bestPick.s] : bestPick.e;
    for (let j = completeFrom; j >= 0 && e > 0; j--) {
      const s = startAt[j][e];
      const p = prevEndAt[j][e];
      if (s < 0) return; // 理论上不会发生；防脏数据
      path.push({ index: fromIndex + j, start: startFrame + s, end: startFrame + e, partial: false });
      e = p;
    }
    path.reverse();
    if (bestPick.partial) {
      path.push({
        index: fromIndex + bestPick.j,
        start: startFrame + bestPick.s,
        end: totalFrames,
        partial: true,
      });
    }

    // 只提交「完整且结束帧 ≤ 提交边界」的路径前缀（单调，不回跳）
    const lastEnd = committed.length ? committed[committed.length - 1].end : 0;
    for (const seg of path) {
      if (seg.partial) break;
      if (seg.end > limitFrame) break;
      if (seg.start >= lastEnd && seg.end > seg.start) {
        committed.push({ index: seg.index, start: seg.start, end: seg.end });
      }
    }
  }

  function energyCost(plan, meanEff, meanHigh, activeRatio, target, minMean) {
    // 只罚「不够」不罚「过满」——元音核能量到 target 即满，避免把静音混进来拉低均值
    let ec = Math.max(0, target - meanEff) ** 2;
    if (meanEff < minMean) ec += (minMean - meanEff) * 8;
    ec += config.selfAlign.activeRatioWeight * (1 - activeRatio);
    if (plan.allowsLow && meanEff < target && meanHigh < config.selfAlign.highFloor) {
      const hf = config.selfAlign.highFloor || 1;
      ec += config.selfAlign.highPenalty * 0.5 * (1 - meanHigh / hf);
    }
    return ec;
  }

  return {
    update,
    snapshot,
    get committed() { return committed; },
    get failed() { return failed; },
    get lastUpdate() { return lastUpdate; },
  };
}
