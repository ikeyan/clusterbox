// 楽天市場「注文内容ご確認（自動配信メール）」（order@rakuten.co.jp）の text/plain → 注文の項目
//
// 2026-12 に確認した 4 世代の書式に対応:
//   2016: [受注番号] などの見出しが商品より先。「今回のお買い物で獲得するポイント（全角空白）N」
//   2020: 商品が先。「お支払い金額」。商品ごとの「獲得ポイントN」
//   2022: 商品ごとの「獲得ポイントN」＋「今回のお買い物でNポイント獲得予定」
//   2026: 「今回のお買い物でNポイント獲得予定」。クーポンは名前と枚数付き
// お届け先・注文者・支払い方法・備考の欄は読まない。

import type { Extractor } from "./types.ts";

const num = (s: string | undefined | null): number | null => {
  if (s == null) return null;
  const n = Number(s.replace(/[,，\s]/g, ""));
  return Number.isFinite(n) ? n : null;
};

const field = (text: string, re: RegExp): string | null => re.exec(text)?.[1]?.trim() ?? null;

/** 「価格  2,420(円) x 1(個) = 2,420(円) ※10%税込」 */
const PRICE_RE = /^価格\s+([\d,]+)\(円\)\s*x\s*(\d+)\(個\)\s*=\s*([\d,]+)\(円\)\s*(.*)$/;

interface Item {
  name: string | null;
  options: string[];
  price: number | null;
  units: number | null;
  lineTotal: number | null;
  taxNote: string | null;
  itemPoints: number | null;
}

function parseItems(lines: string[]): Item[] {
  const start = lines.findIndex((l) => l.startsWith("[商品]"));
  if (start < 0) return [];
  const items: Item[] = [];
  let pending: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim();
    if (/^\*{5,}$/.test(line) || line.startsWith("[")) break;
    if (line === "") continue;
    if (/^-{5,}$/.test(line)) {
      pending = [];
      continue;
    }
    const m = PRICE_RE.exec(line);
    if (m) {
      const [name, ...options] = pending;
      const next = (lines[i + 1] ?? "").trim();
      items.push({
        name: name ?? null,
        options: options.filter((o) => /[:：]/.test(o) && o.length < 60),
        price: num(m[1]),
        units: num(m[2]),
        lineTotal: num(m[3]),
        taxNote: m[4]?.trim() || null,
        itemPoints: num(/^獲得ポイント\s*([\d,]+)/.exec(next)?.[1]),
      });
      pending = [];
      continue;
    }
    if (!line.startsWith("獲得ポイント")) pending.push(line);
  }
  return items;
}

/** 「名前」の次の行が「    -500(円) x 1(枚) = 500(円)」 */
function parseCoupons(lines: string[]) {
  const coupons: { name: string; discount: number; count: number }[] = [];
  for (let i = 1; i < lines.length; i++) {
    const m = /^\s*-([\d,]+)\(円\)\s*x\s*(\d+)\(枚\)/.exec(lines[i] ?? "");
    if (!m) continue;
    const each = num(m[1]) ?? 0;
    const count = num(m[2]) ?? 0;
    coupons.push({ name: (lines[i - 1] ?? "").trim(), discount: each * count, count });
  }
  return coupons;
}

export const rakutenOrderConfirmation: Extractor = {
  name: "rakuten-order-confirmation",
  version: 1,
  extract(mail) {
    if (mail.text === null) return null;
    const t = mail.text.replace(/\r\n?/g, "\n");
    const orderNumber = field(t, /^\[受注番号\]\s*(\S+)/m);
    if (!orderNumber) return null;
    const lines = t.split("\n");
    const expectedNew = field(t, /今回のお買い物で([\d,]+)ポイント獲得予定/);
    const expectedOld = field(t, /今回のお買い物で獲得するポイント[\s　]*([\d,]+)/);
    const at = field(t, /^\[日時\]\s*(\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?)/m);
    const shop = field(t, /^\[ショップ名\]\s*(.+)$/m);
    return {
      orderNumber,
      orderedAt: at ? `${at.replace(" ", "T")}${at.length === 16 ? ":00" : ""}+09:00` : null,
      shopName: shop ? shop.replace(/\s*\(39ショップ\)\s*$/, "").trim() : null,
      items: parseItems(lines),
      subtotal: num(field(t, /^小計\s+([\d,]+)\(円\)/m)),
      shippingFee: num(field(t, /^送料計?\s+([\d,]+)\(円\)/m)),
      pointsUsed: num(field(t, /^ポイント利用\s+-([\d,]+)\(円\)/m)) ?? 0,
      couponTotal: num(field(t, /^クーポン利用\s+-([\d,]+)\(円\)/m)) ?? 0,
      coupons: parseCoupons(lines),
      paymentAmount: num(
        field(t, /^(?:お)?支払い金額\s+([\d,]+)\(円\)/m) ?? field(t, /^合計\s+([\d,]+)\(円\)/m),
      ),
      expectedPoints: num(expectedNew ?? expectedOld),
      expectedPointsKind: expectedNew ? "獲得予定" : expectedOld ? "獲得するポイント" : null,
      couponExcludedFromPoints: /クーポンによる値引き分は、ポイント付与対象外/.test(t),
    };
  },
};
