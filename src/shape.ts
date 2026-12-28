// 「いつもの形」の記録と比較。形が違うメールは届けずに隔離する（取りこぼし ＜ 漏洩）。
//
// 本文の骨格は、数字を # にした行のハッシュの集合で表す。行の中身そのものは記録しない
// （宛先の住所など、毎回同じ個人情報の行も「いつも出る行」になりうるため）。
// ハッシュは鍵付き（HMAC-SHA256）にする。鍵が無いと、名前のように推測しやすい行は総当たりで戻せる。

import { createHmac } from "node:crypto";
import type { ParsedMail } from "./mime.ts";
import { fromAddress } from "./mime.ts";

export interface Form {
  /** MIME の葉パートの並び */
  structure: string;
  /** この形のメールにいつも出る行のハッシュ（昇順） */
  lines: string[];
  /** 承認時にこの形だった見本の数 */
  samples: number;
}

export interface Baseline {
  version: 1;
  froms: string[];
  subjects: string[];
  forms: Form[];
}

/** 数字（全角も）を # に、空白を 1 つにまとめる */
export const normalizeLine = (line: string): string =>
  line
    .normalize("NFKC")
    .replace(/\d+(?:[,.]\d+)*/g, "#")
    .replace(/\s+/g, " ")
    .trim();

export const subjectTemplate = (subject: string): string => normalizeLine(subject);

/** 行ハッシュの鍵（32 バイト以上）。記録（Baseline）とは別に、秘密として置く */
export type ShapeKey = Uint8Array;

const MIN_KEY_BYTES = 32;

const hashLine = (key: ShapeKey, line: string): string =>
  createHmac("sha256", key).update(line).digest("hex").slice(0, 16);

/** text/plain（無ければ html のタグを除いたもの）の行ハッシュの集合 */
export function lineHashes(mail: ParsedMail, key: ShapeKey): Set<string> {
  if (key.length < MIN_KEY_BYTES)
    throw new Error(`形の鍵は ${MIN_KEY_BYTES} バイト以上にしてください`);
  const body = mail.text ?? (mail.html ?? "").replace(/<[^>]*>/g, "\n");
  const out = new Set<string>();
  for (const raw of body.split(/\r?\n/)) {
    const l = normalizeLine(raw);
    if (l !== "") out.add(hashLine(key, l));
  }
  return out;
}

const jaccard = (a: Set<string>, b: Set<string>): number => {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 1 : inter / union;
};

export interface BuildOptions {
  /** 同じ形とみなす行集合の近さ（Jaccard） */
  joinThreshold?: number;
  /** 形の中でこの割合以上のメールに出る行を「いつも出る行」とする */
  minShare?: number;
}

/** 承認するメール群から形を作る。書式の世代ごとに別の形になる */
export function buildBaseline(
  mails: readonly ParsedMail[],
  key: ShapeKey,
  opts: BuildOptions = {},
): Baseline {
  const joinThreshold = opts.joinThreshold ?? 0.5;
  const minShare = opts.minShare ?? 0.9;
  const clusters: { structure: string; members: Set<string>[]; union: Set<string> }[] = [];
  for (const m of mails) {
    const structure = m.structure.join(" | ");
    const lines = lineHashes(m, key);
    let best: (typeof clusters)[number] | undefined;
    let bestScore = 0;
    for (const c of clusters) {
      if (c.structure !== structure) continue;
      const s = jaccard(lines, c.union);
      if (s > bestScore) [best, bestScore] = [c, s];
    }
    if (best && bestScore >= joinThreshold) {
      best.members.push(lines);
      for (const x of lines) best.union.add(x);
    } else {
      clusters.push({ structure, members: [lines], union: new Set(lines) });
    }
  }
  const forms = clusters.map((c) => {
    const need = Math.ceil(c.members.length * minShare);
    const lines = [...c.union]
      .filter((x) => c.members.filter((s) => s.has(x)).length >= need)

      .toSorted();
    return { structure: c.structure, lines, samples: c.members.length };
  });
  return {
    version: 1,
    froms: [...new Set(mails.map((m) => fromAddress(m.from)))].toSorted(),
    subjects: [...new Set(mails.map((m) => subjectTemplate(m.subject)))].toSorted(),
    forms,
  };
}

/** 形が合わなければ理由を返す（空配列なら合っている） */
export function checkShape(baseline: Baseline, key: ShapeKey, mail: ParsedMail): string[] {
  const reasons: string[] = [];
  const from = fromAddress(mail.from);
  if (!baseline.froms.includes(from)) reasons.push(`承認時に無かった送信元: ${from}`);
  if (!baseline.subjects.includes(subjectTemplate(mail.subject)))
    reasons.push("承認時に無かった件名の型");
  const structure = mail.structure.join(" | ");
  const candidates = baseline.forms.filter((f) => f.structure === structure);
  if (candidates.length === 0) {
    reasons.push(`承認時に無かった MIME の構造: ${structure}`);
    return reasons;
  }
  const lines = lineHashes(mail, key);
  const missing = candidates.map((f) => f.lines.filter((x) => !lines.has(x)).length);
  const fewest = Math.min(...missing);
  if (fewest > 0)
    reasons.push(
      `本文の骨格が承認時の形と合わない（いちばん近い形でも、いつもの行が ${fewest} 行欠けている）`,
    );
  return reasons;
}
