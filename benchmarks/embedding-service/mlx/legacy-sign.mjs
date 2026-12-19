// Synthetic observations only. Callers supply a fresh test key and the
// isolated database at the time of the original write.
import assert from "node:assert/strict";
import { sign } from "node:crypto";
import { Buffer } from "node:buffer";
export async function signOriginal(pool, shared, rules, privateKey) {
  const { rows } =
    await pool.query(`with ${shared.ggufSourceSetsSql("historical")}
 select source_digest,encode(sha256(convert_to(${shared.ggufDatabaseIdentitySql},'UTF8')),'hex') as database
 from producer_sets,pg_control_system() where state='historical'`);
  assert.equal(rows.length, 1);
  return rules.map(({ rule }) => {
    const observation = {
      format: "koed/gguf-history/v1",
      rule,
      database: rows[0].database,
      sources: [rows[0].source_digest]
    };
    return {
      observation,
      signature: sign(
        null,
        Buffer.from(shared.canonicalizePdsJson(observation)),
        privateKey
      ).toString("base64url")
    };
  });
}
