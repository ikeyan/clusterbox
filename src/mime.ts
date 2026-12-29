// RFC 822 / MIME のメール（生バイト）→ ヘッダ・text/plain・text/html・構造
//
// Gmail API の messages.get(format=raw) が返すのは base64url の生メール。日本の自動配信メールは
// iso-2022-jp・7bit が多いので、バイトを失わないよう latin1 で 1 バイト 1 文字として扱い、
// パートごとに charset でデコードする。

export interface ParsedMail {
  headers: Record<string, string>;
  from: string;
  subject: string;
  text: string | null;
  html: string | null;
  /** 葉パートの "type; charset; encoding" を出現順に並べたもの（形の検査に使う） */
  structure: string[];
}

const bytesToLatin1 = (b: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) {
    s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  }
  return s;
};
const latin1ToBytes = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

function decodeBytes(bytes: Uint8Array, charset: string | null): string {
  const cs = (charset ?? "utf-8").toLowerCase();
  const label = cs === "cp932" || cs === "x-sjis" ? "shift_jis" : cs;
  try {
    // Bun の型は既知のラベルしか受け付けないが、実行時は WHATWG の全ラベルを解釈する
    return new TextDecoder(label as ConstructorParameters<typeof TextDecoder>[0]).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

/** ヘッダ部 → {小文字の名前: 値}。折り返し行はつなぎ、同名は最初のものを採る */
export function parseHeaders(head: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of head
    .replace(/\r\n/g, "\n")
    .replace(/\n[ \t]+/g, " ")
    .split("\n")) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    if (!(k in out)) out[k] = line.slice(i + 1).trim();
  }
  return out;
}

/** RFC 2047: =?charset?B|Q?...?= */
export function decodeWords(s: string | undefined): string {
  return (s ?? "")
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, cs: string, enc: string, data: string) => {
      const bytes =
        enc.toUpperCase() === "B"
          ? Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
          : latin1ToBytes(
              data
                .replace(/_/g, " ")
                .replace(/=([0-9A-F]{2})/gi, (_x, h: string) =>
                  String.fromCharCode(Number.parseInt(h, 16)),
                ),
            );
      return decodeBytes(bytes, cs);
    });
}

const param = (value: string | undefined, name: string): string | null => {
  const m = new RegExp(`${name}\\s*=\\s*"?([^";]+)"?`, "i").exec(value ?? "");
  return m?.[1]?.trim() ?? null;
};

function decodeBody(body: string, encoding: string | undefined, charset: string | null): string {
  const enc = (encoding ?? "7bit").toLowerCase();
  let bytes: Uint8Array;
  if (enc === "base64")
    bytes = Uint8Array.from(atob(body.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  else if (enc === "quoted-printable")
    bytes = latin1ToBytes(
      body
        .replace(/=\r?\n/g, "")
        .replace(/=([0-9A-F]{2})/gi, (_x, h: string) =>
          String.fromCharCode(Number.parseInt(h, 16)),
        ),
    );
  else bytes = latin1ToBytes(body);
  return decodeBytes(bytes, charset);
}

interface Walk {
  text: string | null;
  html: string | null;
  structure: string[];
}

function walk(raw: string, depth: number, acc: Walk): Record<string, string> {
  const sep = raw.search(/\r?\n\r?\n/);
  const head = sep < 0 ? raw : raw.slice(0, sep);
  const body = sep < 0 ? "" : raw.slice(sep).replace(/^\r?\n\r?\n/, "");
  const h = parseHeaders(head);
  const ctHeader = h["content-type"] ?? "text/plain";
  const ctype = (ctHeader.split(";")[0] ?? "").trim().toLowerCase();
  if (ctype.startsWith("multipart/")) {
    const boundary = param(ctHeader, "boundary");
    if (!boundary || depth > 8) return h;
    const esc = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const chunks = body.split(new RegExp(`^--${esc}(?:--)?[ \\t]*\\r?$`, "m")).slice(1, -1);
    for (const c of chunks) walk(c.replace(/^\r?\n/, ""), depth + 1, acc);
    return h;
  }
  const charset = param(ctHeader, "charset");
  const encoding = (h["content-transfer-encoding"] ?? "7bit").toLowerCase();
  acc.structure.push(`${ctype}; ${(charset ?? "-").toLowerCase()}; ${encoding}`);
  if (ctype === "text/plain" && acc.text === null) acc.text = decodeBody(body, encoding, charset);
  if (ctype === "text/html" && acc.html === null) acc.html = decodeBody(body, encoding, charset);
  return h;
}

export function parseMail(raw: Uint8Array): ParsedMail {
  const acc: Walk = { text: null, html: null, structure: [] };
  const headers = walk(bytesToLatin1(raw), 0, acc);
  return {
    headers,
    from: decodeWords(headers["from"]),
    subject: decodeWords(headers["subject"]),
    ...acc,
  };
}

/** "名前 <a@b.c>" や "a@b.c" → 小文字のアドレス */
export function fromAddress(from: string): string {
  const m = /<([^>]+)>/.exec(from);
  return (m?.[1] ?? from).trim().toLowerCase();
}
