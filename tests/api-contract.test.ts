import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// Structural checks of the OpenAPI draft (docs/api/openapi.yaml). Not a full OpenAPI validator: it checks the rules
// this contract promises, so a change that breaks one of them fails CI.
const doc = parse(readFileSync(new URL('../docs/api/openapi.yaml', import.meta.url), 'utf8'));
const contract = readFileSync(new URL('../docs/ambs-integration/http-contract-draft.md', import.meta.url), 'utf8');

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const operations = Object.entries(doc.paths as Record<string, Record<string, any>>).flatMap(([path, item]) =>
    METHODS.filter((m) => item[m]).map((m) => ({ path, method: m, op: item[m], shared: item.parameters ?? [] }))
);

// Every "$ref" in the document, and every string value anywhere under a node
const refs: string[] = [];
const strings: string[] = [];
const walk = (n: unknown) => {
    if (Array.isArray(n)) n.forEach(walk);
    else if (n && typeof n === 'object') for (const [k, v] of Object.entries(n)) k === '$ref' && typeof v === 'string' ? refs.push(v) : walk(v);
    else if (typeof n === 'string') strings.push(n);
};
walk(doc);
const resolve = (ref: string) =>
    ref
        .slice(2)
        .split('/')
        .reduce((o: any, k) => (o ? o[k] : undefined), doc);
const paramsOf = (o: { op: any; shared: any[] }) => [...o.shared, ...(o.op.parameters ?? [])].map((p) => (p.$ref ? resolve(p.$ref) : p));

describe('OpenAPI draft: company, membership, roles, invitations', () => {
    it('is OpenAPI 3.1, marked as a draft, and every $ref resolves', () => {
        expect(doc.openapi).toBe('3.1.0');
        // approved by the owner on 2026-11-21 (was: DRAFT — NOT APPROVED, until round 4)
        expect(doc.info.description).toMatch(/APPROVED by the owner on 2026-11-21/);
        expect(refs.length).toBeGreaterThan(0);
        for (const r of refs) expect([r, resolve(r) !== undefined]).toEqual([r, true]);
    });

    it('never takes the company from the request: no tenant parameter, and tenant_id only in the company choice', () => {
        for (const o of operations) for (const p of paramsOf(o)) expect([o.path, p.name]).not.toEqual([o.path, expect.stringMatching(/tenant/i)]);
        const bodiesWithTenant = operations.filter((o) => JSON.stringify(o.op.requestBody ?? {}).includes('tenant_id')).map((o) => o.op.operationId);
        expect(bodiesWithTenant).toEqual(['selectCompany']);
    });

    // Review round 9: the test above reads the body as written, and a body that references its schema by $ref hides
    // the schema's fields from it (a tenant_id put into ExpenseCreate was not caught). This one resolves every $ref.
    it('never takes the company from a request body, with every $ref resolved', () => {
        const fields = (n: any, seen = new Set<string>()): string[] => {
            if (Array.isArray(n)) return n.flatMap((v) => fields(v, seen));
            if (!n || typeof n !== 'object') return [];
            if (typeof n.$ref === 'string') {
                if (seen.has(n.$ref)) return [];
                seen.add(n.$ref);
                return fields(resolve(n.$ref), seen);
            }
            return [...Object.keys(n.properties ?? {}), ...Object.values(n).flatMap((v) => fields(v, seen))];
        };
        const withTenant = operations.filter((o) => fields(o.op.requestBody ?? {}).some((k) => /tenant/i.test(k))).map((o) => o.op.operationId);
        expect(withTenant).toEqual(['selectCompany']);
        expect(operations.filter((o) => o.op.requestBody).length).toBeGreaterThanOrEqual(17); // every body of S1, S2 and S3 is looked at
    });

    it('requires an Idempotency-Key on every defined mutation', () => {
        for (const o of operations.filter((o) => o.method !== 'get' && o.op['x-ambs-status'] !== 'placeholder'))
            expect([o.op.operationId, paramsOf(o).some((p) => p.name === 'Idempotency-Key' && p.required)]).toEqual([o.op.operationId, true]);
    });

    // §4.3: a mutation carries what the page believes about the company, as the context generation (round-3 review)
    it('requires X-AMBS-Context-Generation on every defined mutation, as a header that is not a tenant id', () => {
        const mutations = operations.filter((o) => o.method !== 'get' && o.op['x-ambs-status'] !== 'placeholder');
        expect(mutations.length).toBeGreaterThan(0);
        for (const o of mutations) {
            const p = paramsOf(o).find((x) => x.name === 'X-AMBS-Context-Generation');
            expect([o.op.operationId, p?.in, p?.required, p?.schema?.type]).toEqual([o.op.operationId, 'header', true, 'integer']);
        }
        expect(doc.components.responses.Conflict.description).toMatch(/tenant_changed/);
    });

    // Round-4 review: a missing or malformed header is a page fault (400), not an old tab (409), so it never triggers a reload
    it('answers a missing header with 400 context_generation_required and a stale one with 409 tenant_changed', () => {
        const param = doc.components.parameters.ContextGeneration;
        expect(param.description).toMatch(/Missing or malformed → `400 context_generation_required`/);
        expect(param.description).toMatch(/different from the session's current one → `409 tenant_changed`/);
        expect(doc.components.schemas.ErrorCode.enum).toContain('context_generation_required');
        expect(doc.components.responses.Conflict.description).not.toMatch(/missing/i);
        for (const o of operations.filter((o) => o.method !== 'get' && o.op['x-ambs-status'] !== 'placeholder')) {
            const r = o.op.responses['400'];
            expect([o.op.operationId, r?.$ref]).toEqual([o.op.operationId, '#/components/responses/BadRequest']);
        }
        expect(doc.components.responses.BadRequest.description).toMatch(/context_generation_required/);
    });

    // Changed requirement, stated openly: owner decisions 1 and 2 of 2026-12-01 (contract 1.5.1 draft). Until 1.5.0 the
    // only body without generations was 401. 1.5.1 adds exactly two, each for one code: 409 session_rotated
    // (SessionRotatedBody, §4.9) and 503 service_unavailable when the session could not be read (SessionUnreadableBody).
    // Every other body, the other branch of those two responses included, still carries them.
    it('carries the session generations in every 2xx JSON body and every error body except 401, session_rotated and an unreadable session (§3.3, 1.5.1)', () => {
        const deref = (n: any) => (n?.$ref ? resolve(n.$ref) : n);
        const schemaOf = (r: any) => deref(deref(r).content?.['application/json']?.schema);
        const withSession = (sch: any) =>
            (sch.required ?? []).includes('session') && sch.properties?.session?.$ref === '#/components/schemas/SessionGenerations';
        const WITHOUT: Record<string, string> = { '409': '#/components/schemas/SessionRotatedBody', '503': '#/components/schemas/SessionUnreadableBody' };
        for (const o of operations.filter((o) => o.op['x-ambs-status'] !== 'placeholder'))
            for (const [status, r] of Object.entries(o.op.responses as Record<string, any>)) {
                const sch = schemaOf(r);
                if (!sch) continue; // 204 has no body
                if (!sch.oneOf) {
                    expect([o.op.operationId, status, withSession(sch)]).toEqual([o.op.operationId, status, status !== '401']);
                    continue;
                }
                // a oneOf body: every branch carries the generations but the one named for this status
                const branches = sch.oneOf.map((b: any) => [b.$ref ?? null, withSession(deref(b.allOf?.[0] ?? b))]);
                expect([o.op.operationId, status, branches]).toEqual([
                    o.op.operationId,
                    status,
                    [
                        [status === '503' ? '#/components/schemas/ErrorBody' : null, true],
                        [WITHOUT[status], false]
                    ]
                ]);
            }
    });

    it('keeps no cookie or secret in the operation log, and says what a retry returns', () => {
        expect(doc.info.description).toMatch(/never a `Set-Cookie`, a session id, a context token or any secret/);
        const select = operations.find((o) => o.op.operationId === 'selectCompany')!.op;
        expect(select.description).toMatch(/a retry never receives a cookie/);
        expect(select.description).toMatch(/session_rotated/);
        expect(select.description).toMatch(/same body/); // refusal is the same whether the company exists or not
    });

    it('has system roles only at launch: /roles is read-only (D-API-1)', () => {
        expect(Object.keys(doc.paths['/roles'])).toEqual(['get']);
        expect(Object.keys(doc.paths).filter((p) => p.startsWith('/roles/'))).toEqual([]);
    });

    it('requires the session cookie everywhere except the sign-in placeholder', () => {
        expect(Object.keys(doc.security[0])).toEqual(['sessionCookie']);
        expect(doc.components.securitySchemes.sessionCookie).toMatchObject({ type: 'apiKey', in: 'cookie' });
        expect(doc.components.securitySchemes.sessionCookie.name.startsWith('__Host-')).toBe(true);
        const open = operations.filter((o) => Array.isArray(o.op.security) && o.op.security.length === 0).map((o) => o.op.operationId);
        expect(open).toEqual(['signIn']);
    });

    it('leaves sign-in, sign-out and accepting an invitation as placeholders until Q2', () => {
        const placeholders = operations.filter((o) => o.op['x-ambs-status'] === 'placeholder').map((o) => o.op.operationId);
        expect(placeholders.sort()).toEqual(['acceptInvitation', 'signIn', 'signOut']);
        for (const o of operations.filter((o) => o.op['x-ambs-status'] === 'placeholder')) expect(Object.keys(o.op.responses)).toEqual(['501']);
    });

    it('has unique operation ids, and every operation answers 401 or is a placeholder', () => {
        const ids = operations.map((o) => o.op.operationId);
        expect(new Set(ids).size).toBe(ids.length);
        for (const o of operations.filter((o) => o.op['x-ambs-status'] !== 'placeholder'))
            expect([o.op.operationId, '401' in o.op.responses]).toEqual([o.op.operationId, true]);
    });

    it('keeps every error code of the contract draft section 3.3 in the Error enum', () => {
        const section = contract.slice(contract.indexOf('### 3.3'), contract.indexOf('\n## 4.'));
        const codes = [...section.matchAll(/^\| `([a-z_]+)`/gm)].map((m) => m[1]).filter((c) => c !== 'code');
        expect(codes.length).toBe(18); // + context_generation_required (owner approval via review round 4, 2026-11-21)
        const enumCodes: string[] = doc.components.schemas.ErrorCode.enum;
        for (const c of codes) expect(enumCodes).toContain(c);
    });

    it('uses sample data only: identifiers start with SAMPLE, e-mails are on example.invalid, no amount anywhere', () => {
        const idLike = strings.filter((s) => /^[A-Za-z]+-[A-Z0-9-]+$/.test(s) && /TENANT|USER|ROLE|MEMBERSHIP|INVITATION|IDEMPOTENCY/.test(s));
        expect(idLike.length).toBeGreaterThan(0);
        for (const s of idLike) expect(s.startsWith('SAMPLE-')).toBe(true);
        for (const s of strings.filter((s) => /@/.test(s) && !/\s/.test(s))) expect(s.endsWith('@example.invalid')).toBe(true);
        // round 9: S3 expenses bring money (owner request); the rule holds on every schema not marked x-ambs-zone: F1
        const nonMoney = Object.fromEntries(Object.entries(doc.components.schemas as Record<string, any>).filter(([, v]) => v['x-ambs-zone'] !== 'F1'));
        expect(Object.keys(nonMoney).length).toBeGreaterThan(20);
        const keys = JSON.stringify(nonMoney);
        expect(keys).not.toMatch(/"(amount|price|cost|total|balance)"/i);
    });

    it('never returns an invitation token', () => {
        expect(Object.keys(doc.components.schemas.Invitation.properties)).not.toContain('token');
        expect(JSON.stringify(doc.components.schemas)).not.toMatch(/"token(_hash)?"/);
    });
});
