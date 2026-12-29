// 取り出した値 → 外へ出す値。許可リスト（output）に無い項目は捨て、形の合わない値があれば届けない。

import type { FieldSpec } from "./config.ts";

export type OutputResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; problems: string[] };

const DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function checkValue(spec: FieldSpec, v: unknown, where: string, problems: string[]): unknown {
  switch (spec.type) {
    case "string": {
      if (typeof v !== "string") return void problems.push(`${where}: 文字列ではない`);
      if (spec.maxLength !== undefined && [...v].length > spec.maxLength) {
        return void problems.push(`${where}: ${spec.maxLength} 文字を超える`);
      }
      // ^a|b$ のような選択でも全体一致になるよう、外側を包んでから照らす
      if (spec.pattern !== undefined && !new RegExp(`^(?:${spec.pattern})$`, "u").test(v)) {
        return void problems.push(`${where}: 形 ${spec.pattern} に合わない`);
      }
      return v;
    }
    case "integer": {
      if (!Number.isSafeInteger(v)) return void problems.push(`${where}: 整数ではない`);
      const n = v as number;
      if (spec.min !== undefined && n < spec.min)
        return void problems.push(`${where}: ${spec.min} 未満`);
      if (spec.max !== undefined && n > spec.max)
        return void problems.push(`${where}: ${spec.max} を超える`);
      return n;
    }
    case "boolean":
      if (typeof v !== "boolean") return void problems.push(`${where}: true/false ではない`);
      return v;
    case "datetime":
      if (typeof v !== "string" || !DATETIME_RE.test(v))
        return void problems.push(`${where}: 日時の形ではない`);
      return v;
    case "array": {
      if (!Array.isArray(v)) return void problems.push(`${where}: 配列ではない`);
      if (v.length > spec.maxItems)
        return void problems.push(`${where}: ${spec.maxItems} 件を超える`);
      return v.map((item, i) => projectObject(spec.of, item, `${where}[${i}]`, problems));
    }
  }
}

function projectObject(
  specs: Record<string, FieldSpec>,
  data: unknown,
  where: string,
  problems: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    problems.push(`${where || "(全体)"}: オブジェクトではない`);
    return out;
  }
  const src = data as Record<string, unknown>;
  for (const [k, spec] of Object.entries(specs)) {
    const v = src[k];
    const path = where ? `${where}.${k}` : k;
    if (v === undefined || v === null) {
      if (spec.required) problems.push(`${path}: 必須なのに空`);
      continue;
    }
    const checked = checkValue(spec, v, path, problems);
    if (checked !== undefined) out[k] = checked;
  }
  return out;
}

/** 許可リストに合わせて取り出し、1 つでも問題があれば届けない */
export function projectOutput(specs: Record<string, FieldSpec>, data: unknown): OutputResult {
  const problems: string[] = [];
  const value = projectObject(specs, data, "", problems);
  return problems.length > 0 ? { ok: false, problems } : { ok: true, value };
}
