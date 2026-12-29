import type { ParsedMail } from "../src/mime.ts";

/**
 * 取り出し器。メール → 項目。取り出せなければ null（そのメールは届けない）。
 * 個人情報の欄（宛先・注文者など）は読まないこと。外へ出る項目は用途設定の output でさらに絞られる。
 */
export interface Extractor {
  name: string;
  /** 出力の意味が変わる変更をしたら上げる。上げると用途の承認がやり直しになる */
  version: number;
  extract(mail: ParsedMail): Record<string, unknown> | null;
}
