import { describe, expect, test } from "bun:test";
import { rakutenOrderConfirmation as ex } from "../extractors/rakuten-order-confirmation.ts";
import { ConfigError, parsePurpose } from "../src/config.ts";
import { decodeWords, fromAddress, parseMail } from "../src/mime.ts";
import { projectOutput } from "../src/output.ts";
import { evaluate } from "../src/pipeline.ts";
import { buildBaseline, checkShape } from "../src/shape.ts";
import { encodedWord, fixture, mail, rawMail } from "./helpers.ts";

const EXAMPLE = await Bun.file(
  new URL("../examples/purposes/rakuten-order-confirmation.yaml", import.meta.url),
).text();
const GENERATIONS = [
  "2016-12.txt",
  "2020-12.txt",
  "2022-12.txt",
  "2026-11-coupon.txt",
  "2026-08-multi.txt",
];
const texts = Object.fromEntries(
  await Promise.all(GENERATIONS.map(async (n) => [n, await fixture(`rakuten-order/${n}`)])),
);
const text = (n: string): string => texts[n] ?? "";
/** 形の鍵（テスト用の固定値） */
const KEY = new Uint8Array(32).fill(7);

/** 同じ書式で値（受注番号・商品名・金額）だけ違うメールを作る */
const variant = (t: string, i: number) =>
  t
    .replace(
      /(\[受注番号\]\s*\d{6}-\d{8}-)\d+/,
      (_m, p: string) => `${p}${String(1000000000 + i).slice(-10)}`,
    )
    .replace(/^(.*\(\d+\))$/m, `テスト商品その${i}($1)`);

describe("mime", () => {
  test("multipart/alternative・iso-2022-jp を読み、件名・送信元・構造を取る", () => {
    const m = mail({ text: text("2026-11-coupon.txt") });
    expect(m.subject).toBe("【楽天市場】注文内容ご確認（自動配信メール）");
    expect(fromAddress(m.from)).toBe("order@rakuten.co.jp");
    expect(m.text?.trim()).toBe(text("2026-11-coupon.txt").trim());
    expect(m.html).toContain("<html>");
    expect(m.structure).toEqual(["text/plain; iso-2022-jp; 7bit", "text/html; iso-2022-jp; 7bit"]);
  });

  test("base64・quoted-printable・RFC 2047", () => {
    const b64 = parseMail(
      new TextEncoder().encode(
        `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${btoa(String.fromCharCode(...new TextEncoder().encode("獲得予定")))}`,
      ),
    );
    expect(b64.text).toBe("獲得予定");
    const qp = parseMail(
      new TextEncoder().encode(
        "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n=E7=8D=B2=E5=BE=97=\r\nOK",
      ),
    );
    expect(qp.text).toBe("獲得OK");
    expect(decodeWords(`${encodedWord("楽天")} =?UTF-8?Q?=E5=B8=82=E5=A0=B4?=`)).toBe("楽天市場");
  });
});

describe("config", () => {
  test("例の設定が読める", () => {
    const p = parsePurpose(EXAMPLE);
    expect(p.id).toBe("rakuten-order-confirmation");
    expect(p.extractor).toEqual({ name: "rakuten-order-confirmation", version: 1 });
    expect(p.match.from).toEqual(["order@rakuten.co.jp"]);
  });

  test("問題はまとめて報告する（長さ・形の無い文字列、知らないキー、期間指定、鍵、全体一致でない pattern）", () => {
    const bad = EXAMPLE.replace(
      "shopName: { type: string, maxLength: 80 }",
      "shopName: { type: string }\n  memo: { type: string, pattern: 'x' }",
    )
      .replace("gmailQuery: 'from:", "gmailQuery: 'after:2026/01/01 from:")
      .replace(/recipient: .*/, "recipient: ssh-ed25519 AAAA\nendpoint: http://example.invalid");
    try {
      parsePurpose(bad);
      throw new Error("not thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      const msg = (e as ConfigError).problems.join("\n");
      expect(msg).toContain("output.shopName: 文字列には maxLength か pattern が必要");
      expect(msg).toContain("output.memo.pattern: 全体一致");
      expect(msg).toContain("gmailQuery: 期間の指定は");
      expect(msg).toContain("recipient: age の公開鍵");
      expect(msg).toContain('知らないキー "endpoint"');
    }
  });

  test("gmailQuery の期間指定は older: と newer: も止める", () => {
    for (const q of ["older:2026/01/01", "newer:2026/01/01", "newer_than:7d"]) {
      const yaml = EXAMPLE.replace("gmailQuery: 'from:", `gmailQuery: '${q} from:`);
      expect(() => parsePurpose(yaml)).toThrow("gmailQuery: 期間の指定は");
    }
  });
});

describe("output", () => {
  const specs = parsePurpose(EXAMPLE).output;

  test("許可リストに無い項目は捨てる", () => {
    const r = projectOutput(specs, {
      orderNumber: "261122-20261110-0000000004",
      orderedAt: "2026-11-10T22:31:04+09:00",
      secret: "x",
      items: [{ name: "a", price: 1, units: 1, lineTotal: 1, options: ["種類：x"] }],
    });
    expect(r).toEqual({
      ok: true,
      value: {
        orderNumber: "261122-20261110-0000000004",
        orderedAt: "2026-11-10T22:31:04+09:00",
        items: [{ name: "a", price: 1, units: 1, lineTotal: 1 }],
      },
    });
  });

  test("形が 1 つでも合わなければ届けない（長さ・形・必須・件数・型）", () => {
    const r = projectOutput(specs, {
      orderNumber: "x",
      shopName: "あ".repeat(81),
      expectedPoints: 1.5,
      items: Array.from({ length: 51 }, () => ({})),
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.problems).toEqual([
      "orderNumber: 形 ^\\d{6}-\\d{8}-\\d{8,10}$ に合わない",
      "orderedAt: 必須なのに空",
      "shopName: 80 文字を超える",
      "expectedPoints: 整数ではない",
      "items: 50 件を超える",
    ]);
  });

  test("pattern が ^a|b$ のような選択でも、値の全体で照らす", () => {
    const alt = { code: { type: "string", pattern: "^\\d{3}|x$" } } as const;
    expect(projectOutput(alt, { code: "123 本文の続き" }).ok).toBe(false);
    expect(projectOutput(alt, { code: "123" })).toEqual({ ok: true, value: { code: "123" } });
  });
});

describe("取り出し器 rakuten-order-confirmation@1", () => {
  test.each([
    ["2016-12.txt", 29, "獲得するポイント", 1],
    ["2020-12.txt", 49, "獲得するポイント", 1],
    ["2022-12.txt", 4760, "獲得予定", 1],
    ["2026-11-coupon.txt", 3786, "獲得予定", 1],
    ["2026-08-multi.txt", 2741, "獲得予定", 4],
  ])("%s", (name, points, kind, items) => {
    const r = ex.extract(mail({ text: text(name) }));
    expect(r?.["expectedPoints"]).toBe(points);
    expect(r?.["expectedPointsKind"]).toBe(kind);
    expect((r?.["items"] as unknown[] | undefined)?.length).toBe(items);
    expect(String(r?.["orderedAt"])).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+09:00$/);
    const s = JSON.stringify(r);
    for (const secret of ["テスト 太郎", "架空市", "000-0000", "1234567812345678", "テスト備考"])
      expect(s).not.toContain(secret);
  });
});

describe("形の検査", () => {
  // 各世代 3 通ずつ（値だけ違う）で承認したことにする
  const samples = GENERATIONS.flatMap((n) =>
    [1, 2, 3].map((i) => mail({ text: variant(text(n), i) })),
  );
  const baseline = buildBaseline(samples, KEY);

  test("世代ごとに別の形になる。行の中身は記録しない", () => {
    expect(baseline.forms.length).toBeGreaterThanOrEqual(4);
    expect(baseline.froms).toEqual(["order@rakuten.co.jp"]);
    const json = JSON.stringify(baseline);
    for (const s of ["受注番号", "架空市", "テスト 太郎", "獲得予定"])
      expect(json).not.toContain(s);
  });

  test("承認した世代の新しいメール（値違い）は通る", () => {
    for (const n of GENERATIONS)
      expect(checkShape(baseline, KEY, mail({ text: variant(text(n), 9) }))).toEqual([]);
  });

  test("いつもの行が消えた・送信元が違う・MIME が違うメールは止める", () => {
    const changed = text("2026-11-coupon.txt")
      .replace(/今回のお買い物で[\d,]+ポイント獲得予定\n/, "")
      .replace("[ポイント利用] なし\n", "");
    expect(checkShape(baseline, KEY, mail({ text: changed })).join()).toContain(
      "本文の骨格が承認時の形と合わない",
    );
    expect(
      checkShape(
        baseline,
        KEY,
        mail({ text: text("2026-11-coupon.txt"), from: "phish <order@rakuten-co.example>" }),
      ).join(),
    ).toContain("承認時に無かった送信元");
    expect(
      checkShape(
        baseline,
        KEY,
        mail({ text: text("2026-11-coupon.txt"), layout: "single-utf8" }),
      ).join(),
    ).toContain("MIME の構造");
  });

  test("鍵が違えば形は合わない。短すぎる鍵は使えない", () => {
    const other = new Uint8Array(32).fill(8);
    const reasons = checkShape(baseline, other, mail({ text: text("2026-11-coupon.txt") }));
    expect(reasons.join()).toContain("本文の骨格が承認時の形と合わない");
    expect(() => buildBaseline(samples, new Uint8Array(16))).toThrow("32 バイト以上");
  });
});

describe("pipeline", () => {
  const purpose = parsePurpose(EXAMPLE);
  const baseline = buildBaseline(
    GENERATIONS.map((n) => mail({ text: text(n) })),
    KEY,
  );

  test("当たって形も合えば、許可した項目だけ届ける", () => {
    const v = evaluate(purpose, baseline, KEY, mail({ text: text("2026-11-coupon.txt") }));
    expect(v.kind).toBe("deliver");
    if (v.kind !== "deliver") return;
    expect(Object.keys(v.data).toSorted()).toEqual([
      "couponTotal",
      "expectedPoints",
      "items",
      "orderNumber",
      "orderedAt",
      "paymentAmount",
      "pointsUsed",
      "shippingFee",
      "shopName",
    ]);
    expect(v.data["expectedPoints"]).toBe(3786);
  });

  test("件名・送信元が違えば関係なし（nomatch）", () => {
    const otherSubject = mail({ text: "x", subject: "【楽天市場】発送のお知らせ" });
    expect(evaluate(purpose, baseline, KEY, otherSubject).kind).toBe("nomatch");
    const otherFrom = mail({ text: "x", from: "a@example.com" });
    expect(evaluate(purpose, baseline, KEY, otherFrom).kind).toBe("nomatch");
  });

  test("値の形が合わなければ届けない（例: 店名が長すぎる）", () => {
    const longShop = text("2026-11-coupon.txt").replace(
      "[ショップ名]   テスト24",
      `[ショップ名]   ${"テ".repeat(90)}`,
    );
    const v = evaluate(purpose, baseline, KEY, mail({ text: longShop }));
    expect(v).toEqual({ kind: "quarantine", reasons: ["shopName: 80 文字を超える"] });
  });

  test("取り出し器の版が設定と合わなければ届けない", () => {
    const p2 = parsePurpose(
      EXAMPLE.replace("rakuten-order-confirmation@1", "rakuten-order-confirmation@2"),
    );
    const v = evaluate(p2, baseline, KEY, mail({ text: text("2026-11-coupon.txt") }));
    expect(v).toEqual({
      kind: "quarantine",
      reasons: ["取り出し器 rakuten-order-confirmation@2 が見つからない"],
    });
  });

  test("生メールのバイト列からも同じ結果", () => {
    expect(
      evaluate(purpose, baseline, KEY, parseMail(rawMail({ text: text("2022-12.txt") }))).kind,
    ).toBe("deliver");
  });
});
