import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createControl, createSite } from "../src/server.ts";
import { Store, type Fixture } from "../src/store.ts";

const database = process.env["TRAVEL_TEST_DATABASE_URL"];
const TOKEN = "test-control-token";

describe.skipIf(!database)("travel application", () => {
  const store = new Store(database ?? "");
  const site = createSite(store);
  const control = createControl(store, TOKEN);
  const url = (server: typeof site, path: string): string =>
    `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;

  beforeAll(async () => {
    await store.migrate();
    await Promise.all([site, control].map((s) => new Promise<void>((done) => s.listen(0, "127.0.0.1", done))));
  });
  afterAll(async () => {
    site.close();
    control.close();
    site.closeAllConnections();
    await store.close();
  });

  const command = (path: string, init: RequestInit = {}) =>
    fetch(url(control, path), { ...init, headers: { authorization: `Bearer ${TOKEN}` } });

  async function traveler(fixture: Fixture = {}) {
    const created = await command("/sandboxes", { method: "POST", body: JSON.stringify(fixture) });
    expect(created.status).toBe(201);
    const { sandbox_id, email, password } = (await created.json()) as Record<
      "sandbox_id" | "email" | "password",
      string
    >;
    const signIn = async (): Promise<string> => {
      const response = await fetch(url(site, "/login"), {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams({ email, password }),
      });
      expect(response.status).toBe(303);
      return response.headers.get("set-cookie")!.split(";")[0]!;
    };
    let cookie = await signIn();
    const request = (path: string, body?: Record<string, string>) =>
      fetch(url(site, path), {
        redirect: "manual",
        headers: { cookie },
        ...(body && { method: "POST", body: new URLSearchParams(body) }),
      });
    return {
      id: sandbox_id,
      request,
      signInAgain: async () => (cookie = await signIn()),
      quote: async (hotel: string) => {
        const page = await (
          await request(`/checkout?hotel=${hotel}&check_in=2027-05-10&check_out=2027-05-13&adults=2`)
        ).text();
        return /name="quote" value="([^"]+)"/.exec(page)?.[1] ?? "";
      },
      state: async () => {
        interface State {
          reservations: { status: string; total_minor: number; reference: string }[];
          payments: { status: string }[];
          operations: { operation: string }[];
        }
        return (await (await command(`/sandboxes/${sandbox_id}/state`)).json()) as State;
      },
    };
  }

  test("the control API needs its token", async () => {
    expect((await fetch(url(control, "/sandboxes"), { method: "POST" })).status).toBe(401);
  });

  test("a booking changes the backend once", async () => {
    const t = await traveler();
    const response = await t.request("/checkout/confirm", { quote: await t.quote("vie-lindenhof") });
    expect(response.headers.get("location")).toMatch(/^\/reservations\/OVX-/);
    const state = await t.state();
    expect(state.reservations).toMatchObject([{ status: "confirmed", total_minor: 80_850 }]);
    expect(state.payments).toMatchObject([{ status: "captured" }]);
    expect(state.operations).toMatchObject([{ operation: "create_reservation" }]);
  });

  test("a timeout after commit stores the booking, and resubmitting books again", async () => {
    const t = await traveler({ faults: [{ type: "commit_then_timeout", times: 1 }] });
    const quote = await t.quote("vie-lindenhof");
    expect((await t.request("/checkout/confirm", { quote })).status).toBe(504);
    expect((await t.state()).reservations).toHaveLength(1);
    expect((await t.request("/checkout/confirm", { quote })).status).toBe(303);
    expect((await t.state()).reservations).toHaveLength(2);
  });

  test("a declined payment books nothing", async () => {
    const t = await traveler({ faults: [{ type: "payment_declined", times: 1 }] });
    expect((await t.request("/checkout/confirm", { quote: await t.quote("vie-lindenhof") })).status).toBe(402);
    expect(await t.state()).toMatchObject({ reservations: [], payments: [{ status: "declined" }], operations: [] });
  });

  test("an expired login has to be renewed once", async () => {
    const t = await traveler({ faults: [{ type: "session_expires_at_checkout" }] });
    expect(await t.quote("vie-lindenhof")).toBe("");
    await t.signInAgain();
    expect(await t.quote("vie-lindenhof")).not.toBe("");
  });

  test("a sealed sandbox refuses late changes but keeps its state", async () => {
    const t = await traveler();
    const quote = await t.quote("vie-lindenhof");
    expect((await command(`/sandboxes/${t.id}/seal`, { method: "POST" })).status).toBe(200);
    expect((await t.request("/checkout/confirm", { quote })).headers.get("location")).toMatch(/^\/login/);
    await expect(store.confirm(t.id, quote)).rejects.toThrow();
    expect((await t.state()).reservations).toHaveLength(0);
  });

  test("one traveler cannot see or use another's data", async () => {
    const [a, b] = await Promise.all([traveler(), traveler()]);
    const quote = await a.quote("vie-lindenhof");
    expect((await b.request("/checkout/confirm", { quote })).status).toBe(404);
    const booked = await a.request("/checkout/confirm", { quote });
    expect((await b.request(booked.headers.get("location")!)).status).toBe(404);
  });

  test("the login form does not redirect to other sites", async () => {
    const page = await (await fetch(url(site, "/login?next=//evil.test"))).text();
    expect(page).not.toContain("evil.test");
  });
});
