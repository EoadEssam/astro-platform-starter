import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// Round 13 (owner request 2026-11-29 23:58): contract 1.5.0-draft, NOT APPROVED, drafted on the contract draft path for
// review before merging or releasing. Critical level (money). What it adds for the two financial writes:
// - GET /expense-operations/lookup: the operation recorded under an Idempotency-Key (ids only);
// - the answer to a retry: X-AMBS-Idempotent-Replay (log, durable), and after the 24-hour log the original operation;
// - the operation-log rules the owner decided on 2026-11-29 (22:30, 23:20, 23:49);
// - 429 and 503 on the two writes, and x-ambs-codes on the shared error responses;
// - what the accountant sees, as x-ambs-scenarios whose every step points into this contract.
// The backend checks real gateway answers against this same file (EoadEssam/ambs-platform PR #10, contract conformance).
const doc = parse(readFileSync(new URL('../docs/api/openapi.yaml', import.meta.url), 'utf8'));
const pointer = (p: string) =>
    p
        .replace(/^#\//, '')
        .split('/')
        .map((k) => k.replace(/~1/g, '/').replace(/~0/g, '~'))
        .reduce((o: any, k) => (o ? o[k] : undefined), doc);
const deref = (n: any) => (n?.$ref ? pointer(n.$ref) : n);
const R = doc.components.responses as Record<string, any>;
const H = doc.components.headers as Record<string, any>;
const S = doc.components.schemas as Record<string, any>;
const CODES: string[] = S.ErrorCode.enum;
const lookup = doc.paths['/expense-operations/lookup']?.get;
const createExpense = doc.paths['/expenses'].post;
const recordPayment = doc.paths['/expenses/{expenseId}/payments'].post;
const OPS: Record<string, { op: any; path: string; method: string }> = {
    lookupExpenseOperation: { op: lookup, path: '/expense-operations/lookup', method: 'get' },
    createExpense: { op: createExpense, path: '/expenses', method: 'post' },
    recordExpensePayment: { op: recordPayment, path: '/expenses/{expenseId}/payments', method: 'post' }
};
const units = (a: string) => {
    const [i, f = ''] = a.split('.');
    return BigInt(i) * 10000n + BigInt((f + '0000').slice(0, 4));
};

describe('1.5.0-draft: the lookup by Idempotency-Key', () => {
    it('is one GET, a draft, needing expense.read, with the key in a header and nothing in the URL', () => {
        expect(doc.info.version).toBe('1.5.0-draft');
        expect(Object.keys(doc.paths['/expense-operations/lookup'])).toEqual(['get']);
        expect([lookup.operationId, lookup['x-ambs-status'], lookup['x-ambs-permission']]).toEqual(['lookupExpenseOperation', 'draft', 'expense.read']);
        const params = (lookup.parameters ?? []).map(deref);
        expect(params.map((p: any) => [p.name, p.in, p.required])).toEqual([['Idempotency-Key', 'header', true]]);
        expect([params[0].schema.minLength, params[0].schema.maxLength]).toEqual([16, 128]);
        expect(params.some((p: any) => p.name === 'X-AMBS-Context-Generation' || p.in === 'query' || p.in === 'path')).toBe(false);
        expect(lookup.requestBody).toBeUndefined();
    });

    it('answers ids only, a payment with its own id, and the same 404 for every kind of absence', () => {
        const ok = lookup.responses['200'];
        expect(ok.content['application/json'].schema.$ref).toBe('#/components/schemas/ExpenseOperationResponse');
        expect(ok.headers['Cache-Control'].$ref).toBe('#/components/headers/PrivateNoStore');
        expect(S.ExpenseOperationResponse.required).toEqual(['operation', 'session']);
        const [create, payment] = S.ExpenseOperation.oneOf;
        expect([create.properties.operation_kind.const, create.required]).toEqual(['expense.create', ['operation_kind', 'expense_id']]);
        expect([payment.properties.operation_kind.const, payment.required]).toEqual(['expense.payment', ['operation_kind', 'expense_id', 'payment_id']]);
        for (const v of [create, payment]) expect(v.additionalProperties).toBe(false);
        expect(JSON.stringify(S.ExpenseOperation.oneOf.map((v: any) => v.properties))).not.toMatch(/amount|Money|DecimalAmount/); // ids only, no money
        expect(Object.keys(lookup.responses).sort()).toEqual(['200', '400', '401', '403', '404', '409', '429', '503']);
        expect(lookup.responses['404'].$ref).toBe('#/components/responses/NotFound');
        expect(lookup.description).toMatch(/One answer, `404 not_found`, with no hint which/);
        expect(lookup.description).toMatch(/never proof that nothing was recorded/);
        expect(lookup.description).toMatch(/membership.*permission.*project assignment or scope.*subscription/s);
        expect(lookup.description).toMatch(/never\s+starts a new key/);
    });
});

describe('1.5.0-draft: the answer to a retry of a financial write', () => {
    it('marks a replay with X-AMBS-Idempotent-Replay, optional, log or durable, on the success of both writes', () => {
        expect([H.IdempotentReplay.required, H.IdempotentReplay.schema.enum]).toEqual([false, ['log', 'durable']]);
        for (const [op, status] of [
            [createExpense, '201'],
            [recordPayment, '200']
        ] as const) {
            const r = op.responses[status];
            expect(r.headers['X-AMBS-Idempotent-Replay'].$ref).toBe('#/components/headers/IdempotentReplay');
            expect(r.headers['Cache-Control'].$ref).toBe('#/components/headers/PrivateNoStore');
            expect(r.description).toMatch(/absent on the first execution/);
            expect(Object.keys(r.content['application/json'].examples)).toContain('durable_replay');
        }
    });

    it('marks only a refusal kept in the log (the request itself), never a 403, a 422 or a 503', () => {
        expect([H.IdempotentReplayLogged.required, H.IdempotentReplayLogged.schema.enum]).toEqual([false, ['log']]);
        for (const name of ['BadRequest', 'NotFound', 'Conflict'])
            expect([name, R[name].headers['X-AMBS-Idempotent-Replay'].$ref]).toEqual([name, '#/components/headers/IdempotentReplayLogged']);
        for (const name of ['Forbidden', 'IdempotencyKeyReused', 'Unavailable', 'Unauthenticated', 'RateLimited'])
            expect([name, R[name].headers?.['X-AMBS-Idempotent-Replay']]).toEqual([name, undefined]);
        expect(R.Forbidden.description).toMatch(/on a retry it\s+does not say whether the operation was recorded/);
        expect(R.NotFound.description).toMatch(/On a retry it does not say\s+whether the operation was recorded/);
    });

    it('documents 429 and 503 on both writes (the gateway answers them)', () => {
        for (const op of [createExpense, recordPayment]) {
            expect(op.responses['429'].$ref).toBe('#/components/responses/RateLimited');
            expect(op.responses['503'].$ref).toBe('#/components/responses/Unavailable');
        }
    });

    it('writes the four owner decisions of 2026-11-29 into the Idempotency-Key rules', () => {
        const d = doc.components.parameters.IdempotencyKey.description;
        expect(d).toMatch(/exact decimal value[\s\S]*`250\.5` and `250\.50` are one request, `250\.51` another; a tax left out is not `0` \(22:30\)/);
        expect(d).toMatch(/refused\s+`403 subscription_read_only`, even when its answer is still in the log \(22:30\)/);
        expect(d).toMatch(/follows the reason of a refusal, not its code[\s\S]*evaluated again at every request[\s\S]*\(23:20\)/);
        expect(d).toMatch(/Access coming back sends nothing by itself/);
        expect(d).toMatch(/only a code meaning a rollback, over a live\s+connection, with no transaction left open, does\) \(23:49\)/);
    });
});

describe('1.5.0-draft: error codes, machine-readable', () => {
    it('lists the codes of every shared error response, each one a code of the contract', () => {
        for (const [name, r] of Object.entries(R)) {
            if (name === 'NotDefined') continue;
            expect([name, Array.isArray(r['x-ambs-codes']) && r['x-ambs-codes'].length > 0]).toEqual([name, true]);
            for (const c of r['x-ambs-codes']) expect([name, c, CODES.includes(c)]).toEqual([name, c, true]);
        }
        expect(R.Unavailable['x-ambs-codes']).toEqual(['service_unavailable', 'operation_outcome_unknown']);
        expect(R.Forbidden['x-ambs-codes']).toContain('subscription_read_only');
        for (const c of ['invalid_transition', 'overpayment', 'currency_mismatch', 'category_inactive', 'supplier_inactive', 'project_archived'])
            expect(R.Conflict['x-ambs-codes']).toContain(c);
    });
});

describe('1.5.0-draft: what the accountant sees (x-ambs-scenarios)', () => {
    const scenarios = lookup['x-ambs-scenarios'] as any[];

    it('has the three scenarios the owner asked for', () => {
        expect(scenarios.map((s) => s.id)).toEqual(['lost-confirmation', 'subscription-expired', 'assignment-withdrawn-then-restored']);
    });

    it('points every step at a documented answer of its operation, and every body or example fits it', () => {
        let steps = 0;
        for (const sc of scenarios)
            for (const st of sc.steps) {
                steps++;
                const where = `${sc.id}: ${st.request}`;
                const op = OPS[st.operation]?.op;
                expect([where, Boolean(op)]).toEqual([where, true]);
                const declared = op.responses[String(st.answer.status)];
                expect([where, Boolean(declared)]).toEqual([where, true]);
                // the pointer names the response the operation declares for that status
                const own =
                    declared.$ref ??
                    `#/paths/${OPS[st.operation].path.replace(/~/g, '~0').replace(/\//g, '~1')}/${OPS[st.operation].method}/responses/${st.answer.status}`;
                expect([where, st.answer.response]).toEqual([where, own]);
                const response = pointer(st.answer.response);
                if (st.answer.example) {
                    const ex = response.content['application/json'].examples[st.answer.example];
                    expect([where, Boolean(ex)]).toEqual([where, true]);
                }
                if (st.answer.body) {
                    expect([where, response['x-ambs-codes'].includes(st.answer.body.error.code)]).toEqual([where, true]);
                    expect(Object.keys(st.answer.body).sort()).toEqual(['error', 'session']);
                }
                if (st.answer.replay) expect(deref(response.headers['X-AMBS-Idempotent-Replay']).schema.enum).toContain(st.answer.replay);
                expect([where, typeof st.sees === 'string' && st.sees.length > 10]).toEqual([where, true]);
            }
        expect(steps).toBe(10);
    });

    it('shows the lost confirmation as 503 operation_outcome_unknown, then the lookup, never a new key', () => {
        const [first, look, retry] = scenarios[0].steps;
        expect([first.answer.status, first.answer.body.error.code]).toEqual([503, 'operation_outcome_unknown']);
        expect([look.operation, look.answer.status, look.answer.example]).toEqual(['lookupExpenseOperation', 200, 'payment']);
        expect([retry.answer.status, retry.answer.replay]).toEqual([200, 'durable']);
    });

    it('refuses a retry while the subscription is expired, and still answers the lookup', () => {
        const [retry, look] = scenarios[1].steps;
        expect([retry.answer.status, retry.answer.body.error.code]).toEqual([403, 'subscription_read_only']);
        expect([look.answer.status]).toEqual([200]);
        expect(retry.sees).toMatch(/does not say\s+the payment was not recorded/);
    });

    it('hides the operation while the assignment is withdrawn and shows it again at once when it is restored', () => {
        const [look, retry, lookBack, retryBack] = scenarios[2].steps;
        expect([look.answer.status, retry.answer.status, lookBack.answer.status, retryBack.answer.status]).toEqual([404, 404, 200, 200]);
        expect(lookBack.sees).toMatch(/no 24-hour wait/);
    });
});

describe('1.5.0-draft: the new examples', () => {
    const fresh = ['ExpenseA1LaterReplay', 'ExpenseA4Created', 'ExpenseA4LaterReplay', 'ExpenseOperationPaymentA1', 'ExpenseOperationCreateA4'];

    it('uses SAMPLE identifiers and descriptions only', () => {
        const ids: string[] = [];
        const walk = (n: any, key = '') => {
            if (Array.isArray(n)) n.forEach((v) => walk(v, key));
            else if (n && typeof n === 'object') for (const [k, v] of Object.entries(n)) walk(v, k);
            else if (typeof n === 'string' && (key === 'id' || key.endsWith('_id'))) ids.push(n);
            else if (typeof n === 'string' && key === 'description' && n.length < 60) expect(n).toMatch(/^SAMPLE/);
        };
        for (const name of fresh) walk(doc.components.examples[name].value);
        expect(ids.length).toBeGreaterThan(12);
        for (const id of ids) expect(id.startsWith('SAMPLE-')).toBe(true);
    });

    it('keeps the money right: AED with two decimals, total = amount + tax, outstanding = total − paid', () => {
        for (const name of ['ExpenseA1LaterReplay', 'ExpenseA4Created', 'ExpenseA4LaterReplay']) {
            const e = doc.components.examples[name].value.expense;
            expect(e.project_id).toBe('SAMPLE-PROJECT-A-1'); // an AED project in the S2 examples
            for (const m of [e.amount, e.tax_amount, e.paid_amount, e.total_amount, e.outstanding_amount].filter(Boolean))
                expect([name, m.currency_code, m.decimals, (m.amount.split('.')[1] ?? '').length]).toEqual([name, 'AED', 2, 2]);
            const tax = e.tax_amount ? units(e.tax_amount.amount) : 0n;
            expect(units(e.total_amount.amount)).toBe(units(e.amount.amount) + tax);
            expect(units(e.outstanding_amount.amount)).toBe(units(e.total_amount.amount) - units(e.paid_amount.amount));
        }
        // a durable replay shows the expense as it is now: the same expense, a later state
        const before = doc.components.examples.ExpenseA1.value.expense;
        const now = doc.components.examples.ExpenseA1LaterReplay.value.expense;
        expect([now.id, now.amount, now.total_amount]).toEqual([before.id, before.amount, before.total_amount]);
        expect(units(now.paid_amount.amount) > units(before.paid_amount.amount)).toBe(true);
    });
});
