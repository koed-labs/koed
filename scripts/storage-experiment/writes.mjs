// Only fixture connections use the physical tables. Readers use the stock
// relation names, including the repository's authorized field lookups.
import assert from "node:assert/strict";
function itemQuery(sql) {
  if (
    /^\s*delete from conversation_item_observations where session_id=\$1\s*$/i.test(
      sql
    )
  )
    return "delete from lab_observations where session_id=$1";
  if (/^\s*insert into conversation_items\s*\(/i.test(sql)) {
    if (!/\bon conflict\b/i.test(sql))
      return sql.replace(
        /insert into conversation_items/i,
        "insert into lab_items"
      );
    assert.ok(
      sql.includes("then excluded.raw_json") &&
        sql.includes("else conversation_items.raw_json")
    );
    return sql
      .replace(
        "insert into conversation_items",
        "insert into lab_items as conversation_items"
      )
      .replace("then excluded.raw_json", "then lab_item_json(excluded.*)")
      .replace(
        "else conversation_items.raw_json",
        "else lab_item_json(conversation_items.*)"
      );
  }
  if (
    /^\s*update conversation_items set raw_json=/i.test(sql) ||
    /^vacuum .* conversation_items$/i.test(sql)
  )
    return sql.replace("conversation_items", "lab_items");
  return sql;
}

export async function adaptWrites(pool, encrypted, locations) {
  const {
    rows: [{ oid }]
  } = await pool.query("select 'lab_json'::regtype::oid oid");
  const adapted = new WeakSet();
  pool.on("acquire", (client) => {
    if (adapted.has(client)) return;
    adapted.add(client);
    client.setTypeParser(oid, JSON.parse);
    const original = client.query.bind(client);
    client.query = (sql, values, ...rest) => {
      if (typeof sql !== "string") return original(sql, values, ...rest);
      if (!encrypted) {
        sql = itemQuery(sql).replace(
          /insert into conversation_item_observations\s*\(/i,
          "insert into lab_observations ("
        );
        return original(sql, values, ...rest);
      }
      if (/^\s*insert into conversation_item_observations\s*\(/i.test(sql)) {
        assert.equal(values.length, 32);
        return original(sql, values, ...rest).then((result) => {
          const row = result.rows[0];
          if (row?.inserted)
            locations.set(row.id, {
              labLine: values[18],
              labSession: values[12]
            });
          return result;
        });
      }
      if (
        /^\s*update conversation_items as source\s+set metadata = jsonb_set\(/i.test(
          sql
        )
      ) {
        const match = sql.match(
          /set metadata = (jsonb_set\([\s\S]+\))\s+where source.id = \$1\s*$/
        );
        assert.ok(match);
        assert.equal(rest.length, 0);

        return original(
          sql + " and source.metadata::jsonb is distinct from " + match[1],
          values
        );
      }
      if (!/^\s*insert into encrypted_field_payloads\s*\(/i.test(sql))
        return original(sql, values, ...rest);
      assert.equal(values.length, 26);
      const args = values.slice();
      const binding = {
        sourceTable: args[6],
        sourceId: args[7],
        sourceColumn: args[8]
      };
      const context = {
        ...binding,
        ownerUserId: args[0],
        visibility: args[4],
        encryptionScope: args[5]
      };
      const provenance = JSON.parse(args[16]),
        aad = JSON.parse(args[23]);
      const matches = (obj, required) =>
        Object.entries(required).every(([key, value]) => obj[key] === value);
      // Preserve any exceptions intact. Never infer missing fields or discard
      // additional user, provider, or source-specific context.
      const scope = JSON.parse(args[15]);
      const typed = [null, null, null];
      const compact =
        args[5] === "personal" &&
        matches(provenance, binding) &&
        (matches(aad, context) ||
          (Object.hasOwn(aad, "sourceId") &&
            matches(aad, { ...context, sourceId: aad.sourceId })));
      const trim =
        compact &&
        scope.tenantId === args[0] &&
        typeof scope.objectClass === "string" &&
        provenance.rowFamily === scope.objectClass;
      if (compact) {
        for (const key of Object.keys(binding)) delete provenance[key];
        for (const key of Object.keys(context))
          if (aad[key] === context[key]) delete aad[key];
        if (trim) {
          {
            const uuid =
              /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
            if (
              typeof scope.projectId === "string" &&
              uuid.test(scope.projectId)
            ) {
              typed[0] = scope.projectId;
              delete scope.projectId;
            }
            if (
              typeof aad.conversationItemId === "string" &&
              uuid.test(aad.conversationItemId)
            ) {
              typed[1] = aad.conversationItemId;
              delete aad.conversationItemId;
            }
            if (
              typeof aad.koedStudyZstdBytes === "string" &&
              /^[1-9][0-9]{0,7}$/.test(aad.koedStudyZstdBytes)
            ) {
              typed[2] = Number(aad.koedStudyZstdBytes);
              delete aad.koedStudyZstdBytes;
            } else if (
              typeof aad.koedStudyDeflateV1 === "string" &&
              /^[1-9][0-9]{0,7}$/.test(aad.koedStudyDeflateV1)
            ) {
              typed[2] = -Number(aad.koedStudyDeflateV1);
              delete aad.koedStudyDeflateV1;
            }
          }
          delete provenance.rowFamily;
          delete scope.tenantId;
          args[15] = JSON.stringify(scope);
        }
        args[16] = JSON.stringify(provenance);
        args[23] = JSON.stringify(aad);
      }
      args[18] = Buffer.from(values[18], "base64");
      assert.ok(args[18].toString("base64") === values[18]);
      args.push(compact);

      args.push(trim, ...typed);
      // Triggers can create profile and blob rows. A second statement on the
      // same transaction sees those rows, unlike a RETURNING subquery.
      const [write, columns] = sql.split(/\breturning\b/i);
      assert.ok(columns);
      const extras = [
        "lab_layout",
        "lab_tight",
        "lab_project",
        "lab_parent",
        "lab_length",
        "lab_profile",
        "lab_blob",
        "lab_segment"
      ];
      const text = write
        .replace(
          "insert into encrypted_field_payloads",
          "insert into lab_envelopes"
        )
        .replace(
          /envelope_reencrypted_at\s*\)/,
          "envelope_reencrypted_at, lab_layout, lab_tight, lab_project, lab_parent, lab_length)"
        )
        .replace("$22::jsonb", "lab_pack_key($22::jsonb)")
        .replace(/\$26\s*\)/, "$26,$27,$28,$29,$30,$31)")
        .replace(
          "do update set",
          "do update set " +
            extras.map((k) => k + "=excluded." + k).join(",") +
            ","
        );
      assert.equal(rest.length, 0);
      return original({
        name: "compact_field",
        text: text + " returning id",
        values: args
      }).then(({ rows }) => {
        assert.equal(rows.length, 1);
        return original(
          "select " + columns + " from encrypted_field_payloads where id=$1",
          [rows[0].id]
        );
      });
    };
  });
}
