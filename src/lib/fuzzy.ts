// Fuzzy subsequence matching utilities for command palette / quick-open.

export function fuzzyMatch(query: string, target: string): boolean {
  if (query.length === 0) {
    return true;
  }
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti += 1) {
    if (t[ti] === q[qi]) {
      qi += 1;
    }
  }
  return qi === q.length;
}

export function fuzzyScore(query: string, target: string): number {
  return scoreLoweredQuery(query.toLowerCase(), target);
}

function scoreLoweredQuery(q: string, target: string): number {
  if (q.length === 0) return 1;
  const t = target.toLowerCase();
  let qi = 0;
  let score = 0;
  // -2, not -1: with -1 the first matched character at ti === 0 would satisfy
  // `prevIndex === ti - 1` (-1 === -1) and wrongly collect the contiguity bonus.
  let prevIndex = -2;
  for (let ti = 0; ti < t.length && qi < q.length; ti += 1) {
    if (t[ti] === q[qi]) {
      score += 1;
      if (ti === 0) {
        // Match at the very start of the target.
        score += 5;
      }
      if (prevIndex === ti - 1) {
        // Contiguous with the previous matched character.
        score += 3;
      }
      prevIndex = ti;
      qi += 1;
    }
  }
  return qi === q.length ? score : 0;
}

export function fuzzyFilter<T>(
  items: T[],
  query: string,
  key: (item: T) => string,
  limit?: number,
): T[] {
  if (limit !== undefined) {
    limit = Math.trunc(limit);
    if (!(limit > 0)) return [];
  }
  if (query.trim().length === 0) {
    return limit === undefined ? items : items.slice(0, limit);
  }

  const q = query.toLowerCase();
  if (limit === undefined || limit >= items.length) {
    const ranked: { item: T; score: number }[] = [];
    for (const item of items) {
      const score = scoreLoweredQuery(q, key(item));
      if (score) ranked.push({ item, score });
    }
    return ranked.sort((a, b) => b.score - a.score).map((match) => match.item);
  }

  // Quick Open only displays a small prefix. Keep that many scores and
  // items, skipping ties at the cutoff to preserve the original file order.
  const scores: number[] = [];
  const matches: T[] = [];
  for (const item of items) {
    const score = scoreLoweredQuery(q, key(item));
    if (!score || (scores.length === limit && score <= scores[limit - 1]))
      continue;
    let i = Math.min(scores.length, limit - 1);
    while (i > 0 && score > scores[i - 1]) {
      scores[i] = scores[i - 1];
      matches[i] = matches[i - 1];
      i--;
    }
    scores[i] = score;
    matches[i] = item;
  }
  return matches;
}
