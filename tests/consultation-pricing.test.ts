import assert from "node:assert/strict";
import test from "node:test";
import {
  TAX_REVIEW_PROMO_END_EXCLUSIVE,
  taxReviewPriceAt,
  taxReviewPricingMessage,
} from "../lib/stripe/consultationPricing.ts";

test("2027年3月15日までは税理士相談のテスト価格1,100円を適用する", () => {
  const price = taxReviewPriceAt(new Date("2027-03-15T14:59:59.999Z"));
  assert.equal(price.code, "promo_2026");
  assert.equal(price.amount, 1100);
});

test("2027年3月16日00:00 JSTから通常価格3,300円を適用する", () => {
  assert.equal(TAX_REVIEW_PROMO_END_EXCLUSIVE, "2027-03-15T15:00:00.000Z");
  const price = taxReviewPriceAt(new Date(TAX_REVIEW_PROMO_END_EXCLUSIVE));
  assert.equal(price.code, "standard");
  assert.equal(price.amount, 3300);
});

test("価格案内は税込・期限・将来価格を明示する", () => {
  const message = taxReviewPricingMessage(new Date("2026-07-30T00:00:00Z"));
  assert.match(message, /月100件まで/);
  assert.match(message, /1回1,100円（税込）/);
  assert.match(message, /2027年3月15日まで/);
  assert.match(message, /2027年3月16日以降：1回3,300円（税込）/);
});

test("1月1日から3月15日まで既存の限定Priceを選択する", () => {
  for (const date of ["2027-01-01T00:00:00+09:00", "2027-03-15T23:59:59.999+09:00"]) {
    const price = taxReviewPriceAt(new Date(date));
    assert.equal(price.amount, 1100);
    assert.equal(price.priceIdEnv, "STRIPE_PRICE_TAX_REVIEW_PROMO");
  }
});
test("終了後は通常Priceのみを案内する", () => {
  const now = new Date("2027-03-16T00:00:00+09:00");
  assert.equal(taxReviewPriceAt(now).priceIdEnv, "STRIPE_PRICE_TAX_REVIEW_STANDARD");
  const message = taxReviewPricingMessage(now);
  assert.match(message, /3,300円/);
  assert.doesNotMatch(message, /1,100円/);
});
