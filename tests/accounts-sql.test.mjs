import test from "node:test";
import assert from "node:assert/strict";
import { fillSql } from "../scripts/accounts/fill-sql.mjs";

const fake = { FAKE_USERNAME: "fake_user", FAKE_PIN: "000000", BAD_PIN: "0'; --" };
const get = (k) => fake[k] ?? "";

test("placeholders are filled from the env, other text is untouched", () => {
  assert.equal(fillSql("select f('{{FAKE_USERNAME}}', '{{FAKE_PIN}}', '{x}');", get), "select f('fake_user', '000000', '{x}');");
});

test("a missing value stops the run and names the variable only", () => {
  assert.throws(() => fillSql("'{{FAKE_PIN}}' '{{OTHER_PIN}}'", get), (e) => /OTHER_PIN/.test(e.message) && !/000000/.test(e.message));
});

test("a value that could end the SQL quotes is refused without showing it", () => {
  assert.throws(() => fillSql("'{{BAD_PIN}}'", get), (e) => /BAD_PIN/.test(e.message) && !/--/.test(e.message));
});
