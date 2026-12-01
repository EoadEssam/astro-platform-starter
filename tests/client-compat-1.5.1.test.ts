import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createApi, memoryGeneration } from '../src/app/api/client';
import { errorText } from '../src/app/api/errors';
import { handle, initialState, type MockState } from '../src/app/api/mock-server';
import { decide } from '../src/app/api/outcome';
import { operation, undecided } from '../src/app/s3/operation';
import { dictionaries, languages } from '../src/app/i18n';
import type { ApiRequest, ApiResponse, Company, ExpensePaymentInput } from '../src/app/api/types';

// Does the client of this repository, unchanged, keep working when a gateway answers as the 1.5.1 draft says?
// A stub transport answers with the contract's own 1.5.1 examples; the mock gateway (it stands for the server) carries
// the proposed rule for a company choice replayed after its body was lost. SAMPLE data only.
const doc = parse(readFileSync(new URL('../docs/api/openapi.yaml', import.meta.url), 'utf8'));
const responseExample = (response: string, name: string) =>
    JSON.parse(JSON.stringify(doc.components.responses[response].content['application/json'].examples[name].value));
const COMPANY_A = JSON.parse(JSON.stringify(doc.components.examples.CompanyA.value.company)) as Company;
const PAYMENT: ExpensePaymentInput = { amount: '500.00', currency_code: 'AED', paid_on: '2026-11-20' };
const NOW = Date.parse('2026-11-26T21:00:00Z');

function stub(answers: ((req: ApiRequest) => ApiResponse)[], held = 3) {
    const sent: ApiRequest[] = [];
    const generation = memoryGeneration(held);
    const api = createApi({
        transport: async (req) => {
            sent.push(req);
            const next = answers.shift();
            if (!next) throw new Error('no answer prepared for ' + req.method + ' ' + req.path);
            return next(req);
        },
        generation
    });
    return { api, sent, generation };
}

describe('decision 1: 409 session_rotated without generations', () => {
    it('is read as the code it is, after the one repeat (§4.6); the generation the page holds is not touched', async () => {
        const body = responseExample('Conflict', 'sessionRotated');
        expect(Object.keys(body)).toEqual(['error']);
        const { api, generation, sent } = stub([() => ({ status: 409, body }), () => ({ status: 409, body })]);
        const r = await api.updateCompany({ display_name: 'SAMPLE Company A' }, 'SAMPLE-IDEMPOTENCY-0151-rotated');
        expect(r).toEqual({ ok: false, status: 409, code: 'session_rotated', session: undefined, retried: true });
        expect(sent.length).toBe(2); // the request and its one repeat, the same key
        expect(sent[1].headers['Idempotency-Key']).toBe(sent[0].headers['Idempotency-Key']);
        expect(generation.get()).toBe(3);
        const read = await stub([() => ({ status: 409, body }), () => ({ status: 409, body })]).api.getCompany();
        expect(read).toMatchObject({ ok: false, status: 409, code: 'session_rotated', retried: true });
    });

    // Owner decision 2026-12-01: the exception to "repeat once". The two financial writes are never repeated
    // automatically; the page takes the new context by one reload (tests/session-rotated-money-writes.test.ts).
    it('is never repeated for POST /expenses and POST /expenses/{id}/payments: one request, marked not repeated', async () => {
        const body = responseExample('Conflict', 'sessionRotated');
        const pay = stub([() => ({ status: 409, body }), () => ({ status: 409, body })]);
        expect(await pay.api.recordExpensePayment('SAMPLE-EXPENSE-A-1', PAYMENT, 'SAMPLE-IDEMPOTENCY-0151-pay')).toEqual({
            ok: false,
            status: 409,
            code: 'session_rotated',
            session: undefined,
            notRepeated: true
        });
        expect(pay.sent.map((q) => `${q.method} ${q.path}`)).toEqual(['POST /expenses/SAMPLE-EXPENSE-A-1/payments']);
        const create = stub([() => ({ status: 409, body }), () => ({ status: 409, body })]);
        const made = await create.api.createExpense(
            { project_id: 'SAMPLE-PROJECT-A-1', category_id: 'SAMPLE-EXPCAT-A-1', amount: '1000.00', currency_code: 'AED', incurred_on: '2026-11-20' },
            'SAMPLE-IDEMPOTENCY-0151-create'
        );
        expect(made).toEqual({ ok: false, status: 409, code: 'session_rotated', session: undefined, notRepeated: true });
        expect(create.sent.map((q) => `${q.method} ${q.path}`)).toEqual(['POST /expenses']);
        expect(create.generation.get()).toBe(3);
    });

    it('has words in both languages; after the one repeat, or never repeated, the page reloads once', () => {
        for (const lang of languages) expect(errorText('session_rotated', lang).title.length).toBeGreaterThan(5);
        const guard = { get: () => null, set: () => undefined };
        expect(decide({ status: 409, code: 'session_rotated' }, guard).next).toBe('retryOnce'); // the protocol: repeat once
        expect(decide({ status: 409, code: 'session_rotated', retried: true }, guard)).toEqual({ code: 'session_rotated', next: 'reload', autoReload: true });
        expect(decide({ status: 409, code: 'session_rotated', notRepeated: true }, guard)).toEqual({
            code: 'session_rotated',
            next: 'reload',
            autoReload: true
        });
    });
});

describe('decision 2: 503 service_unavailable without generations (the session could not be read)', () => {
    it('is read as service_unavailable on a read; the generation is not touched', async () => {
        const body = responseExample('Unavailable', 'sessionUnreadable');
        expect(Object.keys(body)).toEqual(['error']);
        const { api, generation } = stub([() => ({ status: 503, body })]);
        const r = await api.getCompany();
        expect(r).toEqual({ ok: false, status: 503, code: 'service_unavailable', session: undefined });
        expect(generation.get()).toBe(3);
    });

    it('keeps a payment undecided and never sends it again: the client cannot tell this 503 apart, so it checks by reading', async () => {
        const body = responseExample('Unavailable', 'sessionUnreadable');
        const { api, sent } = stub([() => ({ status: 503, body })]);
        const paying = operation(
            (b: { expenseId: string; payment: ExpensePaymentInput }, key: string) => api.recordExpensePayment(b.expenseId, b.payment, key),
            { kind: 'payment' }
        );
        const r = await paying.run({ expenseId: 'SAMPLE-EXPENSE-A-1', payment: PAYMENT });
        expect(r).toMatchObject({ ok: false, status: 503, code: 'service_unavailable' });
        expect(undecided(r!)).toBe(true);
        expect(paying.state()).toBe('undecided');
        expect(await paying.run({ expenseId: 'SAMPLE-EXPENSE-A-1', payment: PAYMENT })).toBeNull(); // not sent again
        expect(sent.length).toBe(1);
    });

    it('keeps the other 503 as before: operation_outcome_unknown with the generations', async () => {
        const body = responseExample('Unavailable', 'outcomeUnknown');
        const r = await stub([() => ({ status: 503, body })]).api.getCompany();
        expect(r).toMatchObject({ ok: false, code: 'operation_outcome_unknown', session: body.session });
    });
});

describe('decision 3: Company.status ended (a subscription recorded as expired) and suspended', () => {
    for (const status of ['ended', 'suspended'] as const)
        it(`${status}: a company choice and the current company are read as they are, and shown in both languages`, async () => {
            const company = { ...COMPANY_A, status };
            const { api, generation } = stub([
                () => ({ status: 200, body: { company, session: { generation: 4, context_generation: 5 } } }),
                () => ({ status: 200, body: { company, my_permissions: [], session: { generation: 4, context_generation: 5 } } })
            ]);
            const chosen = await api.selectCompany(company.id, 'SAMPLE-IDEMPOTENCY-0151-' + status);
            expect(chosen.ok && chosen.data.company.status).toBe(status);
            expect(generation.get()).toBe(5); // a company choice adopts the new generation
            const current = await api.getCompany();
            expect(current.ok && current.data.company.status).toBe(status);
            for (const lang of languages) expect(dictionaries[lang][`companyStatus.${status}`]).toBeTruthy();
        });

    it('ended and suspended both refuse an expense change as read-only in the mock (C15), and allow reading', async () => {
        for (const status of ['ended', 'suspended'] as const) {
            const state = initialState();
            const A = Object.keys(state.tenants)[0];
            state.tenants[A].company.status = status;
            const api = createApi({
                transport: async (req) => JSON.parse(JSON.stringify(handle(state, req, { user: 'SAMPLE-USER-2', now: () => NOW }))),
                generation: memoryGeneration()
            });
            await api.listMyMemberships();
            expect((await api.selectCompany(A)).ok).toBe(true);
            const pay = await api.recordExpensePayment('SAMPLE-EXPENSE-A-1', PAYMENT, 'SAMPLE-IDEMPOTENCY-0151-c15-' + status);
            expect([status, pay.ok || pay.code]).toEqual([status, 'subscription_read_only']);
            expect([status, (await api.listExpenseCategories()).ok]).toEqual([status, true]);
        }
    });
});

describe('approved principle (2026-12-01): membership withdrawn after the body of a company choice was lost', () => {
    // SAMPLE-USER-1 is a member of company A and of company B. They choose B; the gateway does it, but the body of its
    // answer is lost on the way (the browser got the headers and the new session id; the page never saw the body, so it
    // still holds its old generation). Their membership in B is then withdrawn. The page retries with the same key.
    const setup = () => {
        const state: MockState = initialState();
        const [A, B] = Object.keys(state.tenants);
        let loseNext = false;
        const api = createApi({
            transport: async (req) => {
                const res = JSON.parse(JSON.stringify(handle(state, req, { user: 'SAMPLE-USER-1', now: () => NOW })));
                if (loseNext) {
                    loseNext = false;
                    throw new Error('SAMPLE: the body of the answer was lost on the way');
                }
                return res;
            },
            generation: memoryGeneration()
        });
        return { state, A, B, api, lose: () => (loseNext = true) };
    };

    it('the retry is refused 403 membership_revoked, carries no company data, and leads to choosing a company', async () => {
        const { state, A, B, api, lose } = setup();
        await api.listMyMemberships();
        expect((await api.selectCompany(A)).ok).toBe(true);
        lose();
        await expect(api.selectCompany(B, 'SAMPLE-IDEMPOTENCY-0151-switch-b')).rejects.toThrow(/lost/);
        expect(state.sessions['SAMPLE-USER-1'].tenant).toBe(B); // the gateway did switch
        const kept = state.log['SAMPLE-USER-1|SAMPLE-IDEMPOTENCY-0151-switch-b'];
        expect(kept.status).toBe(200); // and kept its answer
        state.tenants[B].members.find((m) => m.user.id === 'SAMPLE-USER-1')!.status = 'revoked';

        const retry = await api.selectCompany(B, 'SAMPLE-IDEMPOTENCY-0151-switch-b');
        expect(retry).toMatchObject({ ok: false, status: 403, code: 'membership_revoked' });
        expect(JSON.stringify(retry)).not.toMatch(new RegExp(B)); // no company data in the refusal
        expect(state.sessions['SAMPLE-USER-1'].tenant).toBeNull(); // that company's context is dropped
        expect(state.log['SAMPLE-USER-1|SAMPLE-IDEMPOTENCY-0151-switch-b']).toEqual(kept); // the refusal is not kept
        expect(decide(retry.ok ? ({} as never) : retry, { get: () => null, set: () => undefined }).next).toBe('company');
        // the page then goes to choosing a company: a new page, with no generation yet, lists A only
        const choose = createApi({
            transport: async (req) => JSON.parse(JSON.stringify(handle(state, req, { user: 'SAMPLE-USER-1', now: () => NOW }))),
            generation: memoryGeneration()
        });
        const listed = await choose.listMyMemberships();
        expect(listed.ok && listed.data.memberships.map((m) => m.tenant_id)).toEqual([A]);
    });

    it('for comparison: with the membership still active, the retry returns the stored choice (the 1.5.0 behaviour)', async () => {
        const { state, A, B, api, lose } = setup();
        await api.listMyMemberships();
        expect((await api.selectCompany(A)).ok).toBe(true);
        lose();
        await expect(api.selectCompany(B, 'SAMPLE-IDEMPOTENCY-0151-switch-b2')).rejects.toThrow(/lost/);
        const generationAfterSwitch = state.sessions['SAMPLE-USER-1'].context_generation;
        const retry = await api.selectCompany(B, 'SAMPLE-IDEMPOTENCY-0151-switch-b2');
        expect(retry.ok && retry.data.company.id).toBe(B);
        expect(state.sessions['SAMPLE-USER-1'].context_generation).toBe(generationAfterSwitch); // no second switch
    });
});

describe('a stored company choice replayed when the context has moved on (1.5.1: 409 tenant_changed)', () => {
    // SAMPLE-USER-1 is a member of company A and of company B, both active throughout.
    const page = () => {
        const state: MockState = initialState();
        const [A, B] = Object.keys(state.tenants);
        const api = createApi({
            transport: async (req) => JSON.parse(JSON.stringify(handle(state, req, { user: 'SAMPLE-USER-1', now: () => NOW }))),
            generation: memoryGeneration()
        });
        return { state, A, B, api };
    };

    it('B, then A, then the old request for B again: 409 tenant_changed, no data of B, no switch, the current generations', async () => {
        const { state, A, B, api } = page();
        await api.listMyMemberships();
        const toB = await api.selectCompany(B, 'SAMPLE-IDEMPOTENCY-0151-old-b');
        expect(toB.ok && toB.data.company.id).toBe(B);
        // the old request for B, as that page sent it: the same key, the same body, the generation it held then
        const oldRequest = { ...state.log['SAMPLE-USER-1|SAMPLE-IDEMPOTENCY-0151-old-b'] };
        const generationOfOldPage = String(toB.ok ? toB.session.context_generation - 1 : 0);
        expect((await api.selectCompany(A, 'SAMPLE-IDEMPOTENCY-0151-then-a')).ok).toBe(true);
        const before = JSON.parse(JSON.stringify(state.sessions['SAMPLE-USER-1']));
        expect(before.tenant).toBe(A);
        const res = handle(
            state,
            {
                method: 'POST',
                path: '/session/tenant',
                headers: { 'Idempotency-Key': 'SAMPLE-IDEMPOTENCY-0151-old-b', 'X-AMBS-Context-Generation': generationOfOldPage },
                body: { tenant_id: B }
            },
            { user: 'SAMPLE-USER-1', now: () => NOW }
        );
        expect(res.status).toBe(409);
        expect((res.body as { error: { code: string } }).error.code).toBe('tenant_changed');
        expect(JSON.stringify(res.body)).not.toMatch(new RegExp(B)); // nothing of B in the answer
        expect((res.body as { session: unknown }).session).toEqual({ generation: before.generation, context_generation: before.context_generation });
        expect(state.sessions['SAMPLE-USER-1']).toEqual(before); // still A, no generation moved
        expect(state.log['SAMPLE-USER-1|SAMPLE-IDEMPOTENCY-0151-old-b']).toEqual(oldRequest); // the stored choice untouched
        // and the client would never take it as B: it is a failure, the page reloads into A
        expect(decide({ status: 409, code: 'tenant_changed', session: before }, { get: () => null, set: () => undefined }).next).toBe('reload');
    });

    it('membership back after the context was dropped: the same retry gets 409 tenant_changed; a new choice of B works', async () => {
        const { state, A, B, api } = page();
        await api.listMyMemberships();
        expect((await api.selectCompany(A)).ok).toBe(true);
        let lose = true;
        const lossy = createApi({
            transport: async (req) => {
                const res = JSON.parse(JSON.stringify(handle(state, req, { user: 'SAMPLE-USER-1', now: () => NOW })));
                if (lose && req.path === '/session/tenant') {
                    lose = false;
                    throw new Error('SAMPLE: the body of the answer was lost on the way');
                }
                return res;
            },
            generation: memoryGeneration(state.sessions['SAMPLE-USER-1'].context_generation)
        });
        await expect(lossy.selectCompany(B, 'SAMPLE-IDEMPOTENCY-0151-back')).rejects.toThrow(/lost/);
        const member = state.tenants[B].members.find((m) => m.user.id === 'SAMPLE-USER-1')!;
        member.status = 'revoked';
        expect(await lossy.selectCompany(B, 'SAMPLE-IDEMPOTENCY-0151-back')).toMatchObject({ ok: false, code: 'membership_revoked' });
        expect(state.sessions['SAMPLE-USER-1'].tenant).toBeNull(); // the context of B was dropped
        member.status = 'active'; // the membership comes back
        const before = JSON.parse(JSON.stringify(state.sessions['SAMPLE-USER-1']));
        const again = await lossy.selectCompany(B, 'SAMPLE-IDEMPOTENCY-0151-back');
        expect(again).toMatchObject({ ok: false, status: 409, code: 'tenant_changed' });
        expect(JSON.stringify(again)).not.toMatch(new RegExp(B));
        expect(state.sessions['SAMPLE-USER-1']).toEqual(before); // no company chosen by the replay
        // a new, deliberate choice (a new key) chooses B
        const fresh = createApi({
            transport: async (req) => JSON.parse(JSON.stringify(handle(state, req, { user: 'SAMPLE-USER-1', now: () => NOW }))),
            generation: memoryGeneration()
        });
        await fresh.listMyMemberships(); // the company choice page reads its generation first
        const chosen = await fresh.selectCompany(B, 'SAMPLE-IDEMPOTENCY-0151-new-b');
        expect(chosen.ok && chosen.data.company.id).toBe(B);
        expect(state.sessions['SAMPLE-USER-1'].tenant).toBe(B);
    });
});
