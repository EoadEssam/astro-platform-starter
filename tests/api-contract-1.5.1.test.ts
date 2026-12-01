import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// Contract 1.5.1, a DRAFT for the owner's review. Owner decisions of 2026-12-01, with the design of the shared session
// store (backend issue #7): (1) 409 session_rotated carries no generations (§4.9); (2) a 503 service_unavailable whose
// session could not be read carries none either; (3) Company.status: a subscription recorded as `expired` is `ended`.
// Principle approved by him on 2026-12-01: a stored company choice is shown only while that company is still the
// session's company and the caller's membership in it is still active (another or no company → 409 tenant_changed;
// membership withdrawn → 403 membership_revoked). Compared with the approved 1.5.0 kept byte for byte in
// evidence/contract-1.5.0.
const APPROVED_150 = '0104320bb957ace4c759437dca6f7a3efe6f451bcb0e609c85e6e11c442a9092';
const oldText = readFileSync(new URL('../docs/ambs-integration/evidence/contract-1.5.0/openapi.yaml', import.meta.url));
const OLD = parse(oldText.toString('utf8'));
const NEW = parse(readFileSync(new URL('../docs/api/openapi.yaml', import.meta.url), 'utf8'));
const S = NEW.components.schemas as Record<string, any>;
const R = NEW.components.responses as Record<string, any>;
const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const ops = (doc: any) =>
    Object.entries(doc.paths as Record<string, any>).flatMap(([path, item]) =>
        METHODS.filter((m) => item[m]).map((m) => ({ key: `${m.toUpperCase()} ${path}`, item, op: item[m] }))
    );
// a schema or response without its prose: what a client depends on
const bare = (n: any): any => {
    if (Array.isArray(n)) return n.map(bare);
    if (!n || typeof n !== 'object') return n;
    const out: any = {};
    for (const [k, v] of Object.entries(n)) if (!['description', 'summary', 'example', 'examples'].includes(k)) out[k] = bare(v);
    return out;
};
const schemaOf = (r: any) => r.content['application/json'].schema;
const examplesOf = (r: any) => r.content['application/json'].examples as Record<string, { value: any }>;

describe('1.5.1 against the approved 1.5.0', () => {
    it('compares with the approved 1.5.0, byte for byte, and says it is a draft decided on 2026-12-01', () => {
        expect(createHash('sha256').update(oldText).digest('hex')).toBe(APPROVED_150);
        expect([OLD.info.version, NEW.info.version]).toEqual(['1.5.0', '1.5.1']);
        expect(NEW.info.summary).toMatch(/1\.5\.1 is a DRAFT for the owner's review, approved only when he merges it/);
        expect(NEW.info.description).toMatch(/\*\*1\.5\.1: DRAFT for the owner's review\.\*\* The owner decided its first three points on 2026-12-01/);
        expect(NEW.info.description).toMatch(/\*\*A stored company choice is checked before it is shown\*\* \(principle approved by the owner on 2026-12-01/);
        expect(NEW.info.description).toMatch(/\*\*1\.5\.0: APPROVED by the owner on 2026-11-30\.\*\*/); // unchanged
    });

    it('keeps every path, method, operationId, parameter and request body', () => {
        const before = ops(OLD);
        const after = ops(NEW);
        expect(after.map((o) => [o.key, o.op.operationId])).toEqual(before.map((o) => [o.key, o.op.operationId]));
        for (const o of before) {
            const n = after.find((x) => x.key === o.key)!;
            expect([o.key, bare(n.op.parameters ?? []), bare(n.item.parameters ?? [])]).toEqual([
                o.key,
                bare(o.op.parameters ?? []),
                bare(o.item.parameters ?? [])
            ]);
            expect([o.key, bare(n.op.requestBody)]).toEqual([o.key, bare(o.op.requestBody)]);
            expect([o.key, Object.keys(n.op.responses)]).toEqual([o.key, Object.keys(o.op.responses)]);
        }
        expect(NEW.components.parameters).toEqual(OLD.components.parameters);
    });

    it('adds no error code and no status value, and changes no schema but the error bodies it names', () => {
        expect(S.ErrorCode.enum).toEqual(OLD.components.schemas.ErrorCode.enum);
        expect(S.Company.properties.status.enum).toEqual(['trialing', 'active', 'suspended', 'ended']);
        expect(S.Company.properties.status.enum).toEqual(OLD.components.schemas.Company.properties.status.enum);
        const added = Object.keys(S).filter((k) => !(k in OLD.components.schemas));
        expect(added.sort()).toEqual(['ConflictBody', 'SessionRotatedBody', 'SessionUnreadableBody', 'UnavailableBody']);
        // every 1.5.0 schema keeps its shape; Company and UnauthenticatedBody change their prose only
        for (const [name, old] of Object.entries(OLD.components.schemas as Record<string, any>)) expect([name, bare(S[name])]).toEqual([name, bare(old)]);
        const changedProse = Object.keys(OLD.components.schemas).filter((k) => JSON.stringify(S[k]) !== JSON.stringify(OLD.components.schemas[k]));
        expect(changedProse.sort()).toEqual(['Company', 'UnauthenticatedBody']);
    });

    it('changes only the bodies of Conflict and Unavailable among the shared responses, and keeps their codes', () => {
        const changed = Object.keys(OLD.components.responses).filter((k) => JSON.stringify(bare(R[k])) !== JSON.stringify(bare(OLD.components.responses[k])));
        expect(changed.sort()).toEqual(['Conflict', 'Unavailable']);
        for (const name of ['Conflict', 'Unavailable']) {
            expect(R[name]['x-ambs-codes']).toEqual(OLD.components.responses[name]['x-ambs-codes']);
            expect(bare(R[name].headers)).toEqual(bare(OLD.components.responses[name].headers));
        }
        expect(schemaOf(R.Conflict).$ref).toBe('#/components/schemas/ConflictBody');
        expect(schemaOf(R.Unavailable).$ref).toBe('#/components/schemas/UnavailableBody');
    });
});

describe('1.5.1 (owner decision 1): session_rotated carries no generations', () => {
    it('is the error alone, the one code it allows, nothing else', () => {
        const b = S.SessionRotatedBody;
        expect([b.type, b.additionalProperties, b.required, Object.keys(b.properties)]).toEqual(['object', false, ['error'], ['error']]);
        expect(b.properties.error.allOf[0].$ref).toBe('#/components/schemas/ErrorDetail');
        expect(b.properties.error.allOf[1].properties.code.const).toBe('session_rotated');
        expect(b.description).toMatch(/No data, no generations, no `Set-Cookie`/);
    });

    // Owner decision 2026-12-01: the exception to "repeat once" (tests/session-rotated-money-writes.test.ts)
    it('says the two financial writes are never repeated automatically: one reload, then reads', () => {
        const b = S.SessionRotatedBody;
        expect(b.description).toMatch(/it repeats the request once, with the same `Idempotency-Key` and body/);
        expect(b.description).toMatch(
            /\*\*Except the financial writes\*\* `POST \/expenses` and\s+`POST \/expenses\/\{id\}\/payments` \(owner decision 2026-12-01\): \*\*never repeated automatically\*\*/
        );
        expect(b.description).toMatch(/anything to check afterwards is a read/);
        expect(b.description).toMatch(/One write request in all from the user's click\./);
        expect(NEW.info.description).toMatch(/`POST \/expenses` and `POST \/expenses\/\{id\}\/payments` are never repeated automatically/);
    });

    it('makes every other 409 keep ErrorBody, and session_rotated never take it', () => {
        const [withGenerations, rotated] = S.ConflictBody.oneOf;
        expect(withGenerations.allOf[0].$ref).toBe('#/components/schemas/ErrorBody');
        expect(withGenerations.allOf[1].not.properties.error.properties.code.const).toBe('session_rotated');
        expect(rotated.$ref).toBe('#/components/schemas/SessionRotatedBody');
        expect(S.ErrorBody.required).toEqual(['error', 'session']); // unchanged
    });

    it('shows both kinds of 409 in examples that fit their branch', () => {
        const ex = examplesOf(R.Conflict);
        expect(Object.keys(ex)).toEqual(['tenantChanged', 'sessionRotated']);
        expect(Object.keys(ex.tenantChanged.value).sort()).toEqual(['error', 'session']);
        expect(Object.keys(ex.sessionRotated.value)).toEqual(['error']);
        expect(ex.sessionRotated.value.error.code).toBe('session_rotated');
        expect(ex.tenantChanged.value.error.code).not.toBe('session_rotated');
    });
});

describe('1.5.1 (owner decision 2): a 503 whose session could not be read carries no generations', () => {
    it('is the error alone, service_unavailable only', () => {
        const b = S.SessionUnreadableBody;
        expect([b.type, b.additionalProperties, b.required, Object.keys(b.properties)]).toEqual(['object', false, ['error'], ['error']]);
        expect(b.properties.error.allOf[1].properties.code.const).toBe('service_unavailable');
        expect(b.description).toMatch(/read nothing from the operation log and started nothing/);
        expect(b.description).toMatch(/Not\s+`401`: the session did not end/);
    });

    it('keeps ErrorBody for every other 503, operation_outcome_unknown included', () => {
        expect(S.UnavailableBody.oneOf.map((b: any) => b.$ref)).toEqual(['#/components/schemas/ErrorBody', '#/components/schemas/SessionUnreadableBody']);
        const ex = examplesOf(R.Unavailable);
        expect(Object.keys(ex.outcomeUnknown.value).sort()).toEqual(['error', 'session']);
        expect(ex.outcomeUnknown.value.error.code).toBe('operation_outcome_unknown');
        expect(Object.keys(ex.sessionUnreadable.value)).toEqual(['error']);
        expect(ex.sessionUnreadable.value.error.code).toBe('service_unavailable');
    });

    it('writes the three exceptions into the rule every response follows', () => {
        expect(NEW.info.description).toMatch(
            /Three answers carry none, because they have no session to read them from\s+\(1\.5\.1\): `401` \(no valid session\), `409 session_rotated` \(§4\.9\) and a `503 service_unavailable` whose session could not\s+be read\./
        );
    });
});

describe('1.5.1 (owner decision 3): Company.status mirrors the subscription', () => {
    it('says that expired is ended, and that trialing, active and suspended keep their word', () => {
        expect(S.Company.properties.status.description).toMatch(
            /a subscription the\s+backend records as `expired` is `ended` here; `trialing`, `active` and `suspended` keep their word/
        );
        expect(S.Company.required).toContain('status');
    });
});

describe('1.5.1, principle approved 2026-12-01: a stored company choice is checked before it is shown', () => {
    it('is returned only while that company is still the session\u2019s and the membership is active; never kept', () => {
        const select = NEW.paths['/session/tenant'].post;
        expect(select.description).toMatch(
            /\*\*1\.5\.1 \(principle approved 2026-12-01\):\*\* only\s+while that company is still the session's company and the caller's membership in it is still active\./
        );
        // the context moved on (another company, or none): 409 tenant_changed, current generations, nothing switched
        expect(select.description).toMatch(
            /The\s+session's company is another one or none → `409 tenant_changed` with the current generations, nothing of the\s+stored company, nothing switched;/
        );
        expect(select.description).toMatch(
            /the same company with the membership withdrawn → `403 membership_revoked`,\s+and that context is dropped\. Neither refusal is kept/
        );
        expect(select.responses['409'].$ref).toBe('#/components/responses/Conflict');
        expect(R.Conflict['x-ambs-codes']).toContain('tenant_changed');
        expect(select.responses['403'].$ref).toBe('#/components/responses/Forbidden');
        expect(R.Forbidden['x-ambs-codes']).toContain('membership_revoked');
        // the headers-lost case is unchanged: the old id, session_rotated, no cookie
        expect(select.description).toMatch(/serves only sign-out for 60 seconds \(§4\.9\) → `409 session_rotated`, no `Set-Cookie`, no result/);
    });
});
