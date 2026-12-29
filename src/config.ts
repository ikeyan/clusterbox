// 用途（purpose）の設定ファイル（YAML）の読み込みと厳格な検証
//
// 方針: 外へ出る項目は許可リスト（output）に書いたものだけ。文字列は必ず長さか形で縛る
// （自由文の欄からメール本文が漏れないように）。知らないキーは誤記の可能性があるのでエラーにする。

import { parse as parseYaml } from "yaml";

export type FieldSpec =
  | { type: "string"; required?: boolean; maxLength?: number; pattern?: string }
  | { type: "integer"; required?: boolean; min?: number; max?: number }
  | { type: "boolean"; required?: boolean }
  | { type: "datetime"; required?: boolean }
  | { type: "array"; required?: boolean; maxItems: number; of: Record<string, FieldSpec> };

export interface Purpose {
  id: string;
  gmailQuery: string;
  /** 初回の遡り取得の開始日（YYYY-MM-DD）。無ければ全期間 */
  since: string | null;
  match: { from: string[]; subject: string };
  extractor: { name: string; version: number };
  output: Record<string, FieldSpec>;
  /** 消費側の age 公開鍵 */
  recipient: string;
}

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`設定に問題があります:\n- ${problems.join("\n- ")}`);
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function onlyKeys(o: Obj, allowed: readonly string[], where: string, problems: string[]) {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) problems.push(`${where}: 知らないキー "${k}"`);
  }
}

const isNonNegInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

function validRegex(src: string, where: string, problems: string[]): boolean {
  try {
    return new RegExp(src, "u") instanceof RegExp;
  } catch (e) {
    problems.push(`${where}: 正規表現として不正 (${(e as Error).message})`);
    return false;
  }
}

function parseField(v: unknown, where: string, problems: string[]): FieldSpec | null {
  if (!isObj(v)) {
    problems.push(`${where}: オブジェクトで書いてください`);
    return null;
  }
  const required = v["required"];
  if (required !== undefined && typeof required !== "boolean")
    problems.push(`${where}.required: true/false`);
  const req = required === true ? { required: true } : {};
  switch (v["type"]) {
    case "string": {
      onlyKeys(v, ["type", "required", "maxLength", "pattern"], where, problems);
      const maxLength = v["maxLength"];
      const pattern = v["pattern"];
      if (maxLength === undefined && pattern === undefined) {
        problems.push(`${where}: 文字列には maxLength か pattern が必要（本文の漏れ防止）`);
      }
      if (maxLength !== undefined && !(isNonNegInt(maxLength) && maxLength > 0)) {
        problems.push(`${where}.maxLength: 正の整数`);
      }
      if (pattern !== undefined) {
        if (typeof pattern !== "string") problems.push(`${where}.pattern: 文字列`);
        else if (
          validRegex(`^(?:${pattern})$`, `${where}.pattern`, problems) &&
          !/^\^.*\$$/s.test(pattern)
        ) {
          problems.push(`${where}.pattern: 全体一致にするため ^ で始め $ で終えてください`);
        }
      }
      return {
        type: "string",
        ...req,
        ...(typeof maxLength === "number" ? { maxLength } : {}),
        ...(typeof pattern === "string" ? { pattern } : {}),
      };
    }
    case "integer": {
      onlyKeys(v, ["type", "required", "min", "max"], where, problems);
      const min = v["min"];
      const max = v["max"];
      if (min !== undefined && !Number.isInteger(min)) problems.push(`${where}.min: 整数`);
      if (max !== undefined && !Number.isInteger(max)) problems.push(`${where}.max: 整数`);
      return {
        type: "integer",
        ...req,
        ...(typeof min === "number" ? { min } : {}),
        ...(typeof max === "number" ? { max } : {}),
      };
    }
    case "boolean":
    case "datetime":
      onlyKeys(v, ["type", "required"], where, problems);
      return { type: v["type"], ...req };
    case "array": {
      onlyKeys(v, ["type", "required", "maxItems", "of"], where, problems);
      const maxItems = v["maxItems"];
      if (!(isNonNegInt(maxItems) && maxItems > 0))
        problems.push(`${where}.maxItems: 正の整数が必要`);
      const of = v["of"];
      const fields: Record<string, FieldSpec> = {};
      if (!isObj(of) || Object.keys(of).length === 0) {
        problems.push(`${where}.of: 要素の項目を 1 つ以上書いてください`);
      } else {
        for (const [k, fv] of Object.entries(of)) {
          const f = parseField(fv, `${where}.of.${k}`, problems);
          if (f) fields[k] = f;
        }
      }
      return {
        type: "array",
        ...req,
        maxItems: typeof maxItems === "number" ? maxItems : 0,
        of: fields,
      };
    }
    default:
      problems.push(`${where}.type: string / integer / boolean / datetime / array のどれか`);
      return null;
  }
}

const TOP_KEYS = [
  "id",
  "gmailQuery",
  "since",
  "match",
  "extractor",
  "output",
  "recipient",
] as const;

/** YAML 文字列 → Purpose。問題があれば全部まとめて ConfigError */
export function parsePurpose(yamlText: string): Purpose {
  const problems: string[] = [];
  let doc: unknown;
  try {
    doc = parseYaml(yamlText);
  } catch (e) {
    throw new ConfigError([`YAML として読めない: ${(e as Error).message}`]);
  }
  if (!isObj(doc)) throw new ConfigError(["最上位はオブジェクトで書いてください"]);
  onlyKeys(doc, TOP_KEYS, "(最上位)", problems);

  const id = doc["id"];
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) {
    problems.push("id: 英小文字・数字・ハイフン（64 文字まで）");
  }
  const gmailQuery = doc["gmailQuery"];
  if (typeof gmailQuery !== "string" || gmailQuery.trim() === "")
    problems.push("gmailQuery: 空でない文字列");
  else if (/\b(after|before|older|newer|older_than|newer_than):/i.test(gmailQuery)) {
    problems.push(
      "gmailQuery: 期間の指定は clusterbox が付けるので書かないでください（since を使う）",
    );
  }
  const since = doc["since"];
  if (since !== undefined && !(typeof since === "string" && /^\d{4}-\d{2}-\d{2}$/.test(since))) {
    problems.push("since: YYYY-MM-DD");
  }

  const match = doc["match"];
  let from: string[] = [];
  let subject = "";
  if (!isObj(match)) problems.push("match: オブジェクトで書いてください");
  else {
    onlyKeys(match, ["from", "subject"], "match", problems);
    const f = match["from"];
    if (
      !Array.isArray(f) ||
      f.length === 0 ||
      !f.every((x) => typeof x === "string" && /^[^@\s]+@[^@\s]+$/.test(x))
    ) {
      problems.push("match.from: 送信元メールアドレスの配列（1 つ以上）");
    } else from = f.map((x: string) => x.toLowerCase());
    const s = match["subject"];
    if (typeof s !== "string" || s === "") problems.push("match.subject: 件名の正規表現（必須）");
    else if (validRegex(s, "match.subject", problems)) subject = s;
  }

  const ex = doc["extractor"];
  const em = typeof ex === "string" ? /^([a-z0-9-]+)@(\d+)$/.exec(ex) : null;
  if (!em) problems.push("extractor: 名前@版（例: rakuten-order-confirmation@1）");

  const out = doc["output"];
  const output: Record<string, FieldSpec> = {};
  if (!isObj(out) || Object.keys(out).length === 0)
    problems.push("output: 外へ出す項目を 1 つ以上");
  else {
    for (const [k, v] of Object.entries(out)) {
      const f = parseField(v, `output.${k}`, problems);
      if (f) output[k] = f;
    }
  }

  const recipient = doc["recipient"];
  if (typeof recipient !== "string" || !/^age1[0-9a-z]{58}$/.test(recipient)) {
    problems.push("recipient: age の公開鍵（age1…）");
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return {
    id: id as string,
    gmailQuery: gmailQuery as string,
    since: (since as string | undefined) ?? null,
    match: { from, subject },
    extractor: { name: em?.[1] ?? "", version: Number(em?.[2]) },
    output,
    recipient: recipient as string,
  };
}
