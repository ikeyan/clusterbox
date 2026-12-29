// テスト用: 架空のメール本文から、実メールと同じ形（multipart/alternative・iso-2022-jp・7bit）の生メールを作る

import { parseMail, type ParsedMail } from "../src/mime.ts";

/** Shift_JIS デコーダを総当たりして JIS X 0208 の表を作る（Node/Bun の TextEncoder は utf-8 しか出せない） */
const JIS_TABLE = (() => {
  const dec = new TextDecoder("shift_jis");
  const map = new Map<string, number>();
  for (let hi = 0x81; hi <= 0xef; hi++) {
    if (hi >= 0xa0 && hi <= 0xdf) continue;
    for (let lo = 0x40; lo <= 0xfc; lo++) {
      if (lo === 0x7f) continue;
      const ch = dec.decode(Uint8Array.of(hi, lo));
      if (ch.length !== 1 || ch === "�" || map.has(ch)) continue;
      let h = hi <= 0x9f ? (hi - 0x71) * 2 + 1 : (hi - 0xb1) * 2 + 1;
      let l = lo > 0x7f ? lo - 1 : lo;
      if (l >= 0x9e) {
        h += 1;
        l -= 0x7d;
      } else l -= 0x1f;
      map.set(ch, (h << 8) | l);
    }
  }
  return map;
})();

/** ASCII → ESC ( B、半角カナ → ESC ( I、それ以外 → ESC $ B */
export function iso2022jp(s: string): Uint8Array {
  const out: number[] = [];
  let mode = "ascii";
  const shift = (m: string, esc: number[]) => {
    if (mode !== m) {
      out.push(...esc);
      mode = m;
    }
  };
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x80) {
      shift("ascii", [0x1b, 0x28, 0x42]);
      out.push(code);
    } else if (code >= 0xff61 && code <= 0xff9f) {
      shift("kana", [0x1b, 0x28, 0x49]);
      out.push(code - 0xff61 + 0x21);
    } else {
      const jis = JIS_TABLE.get(ch);
      if (jis === undefined) throw new Error(`JIS に無い文字: ${ch}`);
      shift("jis", [0x1b, 0x24, 0x42]);
      out.push(jis >> 8, jis & 0xff);
    }
  }
  shift("ascii", [0x1b, 0x28, 0x42]);
  return Uint8Array.from(out);
}

const latin1 = (b: Uint8Array) => String.fromCharCode(...b);
export const encodedWord = (s: string) => `=?ISO-2022-JP?B?${btoa(latin1(iso2022jp(s)))}?=`;

export interface MailOptions {
  from?: string;
  subject?: string;
  text: string;
  /** 葉パートの形を変えたいとき（例: utf-8 の単一パート） */
  layout?: "alternative-iso2022jp" | "single-utf8";
}

export function rawMail(o: MailOptions): Uint8Array {
  const from = o.from ?? `${encodedWord("楽天市場")} <order@rakuten.co.jp>`;
  const subject = encodedWord(o.subject ?? "【楽天市場】注文内容ご確認（自動配信メール）");
  if (o.layout === "single-utf8") {
    const body = new TextEncoder().encode(o.text);
    const head = `From: ${from}\r\nSubject: ${subject}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n`;
    return new TextEncoder().encode(head + btoa(latin1(body)));
  }
  const b = "----=_Part_TEST";
  const parts = [
    `From: ${from}`,
    `Subject: ${subject}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${b}"`,
    "",
    `--${b}`,
    "Content-Type: text/plain; charset=iso-2022-jp",
    "Content-Transfer-Encoding: 7bit",
    "",
    latin1(iso2022jp(o.text)),
    `--${b}`,
    "Content-Type: text/html; charset=iso-2022-jp",
    "Content-Transfer-Encoding: 7bit",
    "",
    "<html><body>x</body></html>",
    `--${b}--`,
    "",
  ];
  return Uint8Array.from(parts.join("\r\n"), (c) => c.charCodeAt(0) & 0xff);
}

export const mail = (o: MailOptions): ParsedMail => parseMail(rawMail(o));

export const fixture = (name: string): Promise<string> =>
  Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).text();
