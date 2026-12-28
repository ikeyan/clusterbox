// 1 通のメールを 1 つの用途に通す: 照合 → 形の検査 → 取り出し → 出力の検査
// 迷ったら届けない（quarantine）。照合に当たらないものは nomatch（この用途には関係ない）。

import { findExtractor } from "../extractors/index.ts";
import type { Purpose } from "./config.ts";
import { fromAddress, type ParsedMail } from "./mime.ts";
import { projectOutput } from "./output.ts";
import { checkShape, type Baseline, type ShapeKey } from "./shape.ts";

export type Verdict =
  | { kind: "nomatch" }
  | { kind: "quarantine"; reasons: string[] }
  | { kind: "deliver"; data: Record<string, unknown> };

export function matches(purpose: Purpose, mail: ParsedMail): boolean {
  return (
    purpose.match.from.includes(fromAddress(mail.from)) &&
    new RegExp(purpose.match.subject, "u").test(mail.subject)
  );
}

export function evaluate(
  purpose: Purpose,
  baseline: Baseline,
  shapeKey: ShapeKey,
  mail: ParsedMail,
): Verdict {
  if (!matches(purpose, mail)) return { kind: "nomatch" };

  const shapeProblems = checkShape(baseline, shapeKey, mail);
  if (shapeProblems.length > 0) return { kind: "quarantine", reasons: shapeProblems };

  const extractor = findExtractor(purpose.extractor.name, purpose.extractor.version);
  if (!extractor) {
    return {
      kind: "quarantine",
      reasons: [`取り出し器 ${purpose.extractor.name}@${purpose.extractor.version} が見つからない`],
    };
  }
  let extracted: Record<string, unknown> | null;
  try {
    extracted = extractor.extract(mail);
  } catch (e) {
    return { kind: "quarantine", reasons: [`取り出し器が例外: ${(e as Error).message}`] };
  }
  if (extracted === null)
    return { kind: "quarantine", reasons: ["取り出し器が項目を取り出せなかった"] };

  const out = projectOutput(purpose.output, extracted);
  return out.ok
    ? { kind: "deliver", data: out.value }
    : { kind: "quarantine", reasons: out.problems };
}
