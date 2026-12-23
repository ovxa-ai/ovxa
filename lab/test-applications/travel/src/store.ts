import { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash } from "node:crypto";
import pg from "pg";
import { CURRENCY, findHotel, nightsBetween, priceStay, type Hotel, type Price } from "./catalog.ts";

// Keep DATE columns as the ISO strings they are; a JS Date would shift them by time zone.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => Number(value));

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sandboxes (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  email text NOT NULL UNIQUE,
  password_salt bytea NOT NULL,
  password_hash bytea NOT NULL,
  faults jsonb NOT NULL,
  sealed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS logins (
  token_hash bytea PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES sandboxes ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS quotes (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES sandboxes ON DELETE CASCADE,
  hotel_id text NOT NULL,
  check_in date NOT NULL,
  check_out date NOT NULL,
  adults int NOT NULL CHECK (adults > 0),
  total_minor bigint NOT NULL CHECK (total_minor >= 0)
);
CREATE TABLE IF NOT EXISTS reservations (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES sandboxes ON DELETE CASCADE,
  reference text NOT NULL,
  user_id uuid NOT NULL,
  hotel_id text NOT NULL,
  check_in date NOT NULL,
  check_out date NOT NULL,
  adults int NOT NULL CHECK (adults > 0),
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  status text NOT NULL CHECK (status IN ('confirmed', 'cancelled')),
  from_fixture boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (sandbox_id, reference)
);
CREATE TABLE IF NOT EXISTS payments (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES sandboxes ON DELETE CASCADE,
  reservation_id uuid REFERENCES reservations ON DELETE CASCADE,
  amount_minor bigint NOT NULL,
  status text NOT NULL CHECK (status IN ('captured', 'declined', 'refunded')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS operations (
  seq bigserial PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES sandboxes ON DELETE CASCADE,
  operation text NOT NULL,
  reference text,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS reservations_sandbox ON reservations (sandbox_id);
CREATE INDEX IF NOT EXISTS payments_sandbox ON payments (sandbox_id);
CREATE INDEX IF NOT EXISTS operations_sandbox ON operations (sandbox_id);
`;

export type Fault =
  | { type: "sold_out_at_checkout"; hotel_id: string }
  | { type: "price_increase_at_checkout"; hotel_id: string; percent: number }
  | { type: "commit_then_timeout"; times: number }
  | { type: "hang_before_commit"; times: number }
  | { type: "session_expires_at_checkout"; times?: number }
  | { type: "payment_declined"; times: number };

export interface Fixture {
  reservations?: {
    reference: string;
    hotel_id: string;
    check_in: string;
    check_out: string;
    adults: number;
  }[];
  faults?: Fault[];
}

export interface Stay {
  checkIn: string;
  checkOut: string;
  adults: number;
}

export interface Sandbox {
  id: string;
  user_id: string;
  email: string;
  faults: Fault[];
}

export interface Reservation {
  id: string;
  reference: string;
  hotel: Hotel;
  check_in: string;
  check_out: string;
  adults: number;
  total_minor: number;
  status: "confirmed" | "cancelled";
}

export type ConfirmResult =
  | { kind: "confirmed"; reference: string }
  | { kind: "declined" }
  | { kind: "hang" }
  | { kind: "timeout_after_commit" }
  | { kind: "unknown_quote" };

interface StateRow {
  captured_at: Date;
  reservations: { sandbox_id: string; hotel_id: string; [column: string]: unknown }[];
  payments: { sandbox_id: string; [column: string]: unknown }[];
  operations: { operation: string; reference: string | null; at: string }[];
}

interface QuoteRow {
  hotel_id: string;
  check_in: string;
  check_out: string;
  adults: number;
  total_minor: number;
}

export class FixtureError extends Error {}
/** The session ended; its business state is frozen as evidence. */
export class SealedError extends Error {}

const sha256 = (value: string): Buffer => createHash("sha256").update(value).digest();
const newReference = (): string => `OVX-${randomBytes(4).toString("hex").toUpperCase()}`;

export class Store {
  readonly #pool: pg.Pool;

  constructor(connectionString: string) {
    this.#pool = new pg.Pool({ connectionString, max: 10 });
    // Without a listener an idle-connection error would crash the process.
    this.#pool.on("error", (error) => console.error("database connection lost:", error.message));
  }

  async migrate(): Promise<void> {
    await this.#transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(727001)");
      await tx.query(SCHEMA);
    });
  }

  async ping(): Promise<void> {
    await this.#pool.query("SELECT 1");
  }

  close(): Promise<void> {
    return this.#pool.end();
  }

  async #transaction<T>(work: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
    const tx = await this.#pool.connect();
    try {
      await tx.query("BEGIN");
      const result = await work(tx);
      await tx.query("COMMIT");
      return result;
    } catch (error) {
      await tx.query("ROLLBACK");
      throw error;
    } finally {
      tx.release();
    }
  }

  async createSandbox(fixture: Fixture) {
    const id = randomUUID();
    const userId = randomUUID();
    const email = `traveler-${id.slice(0, 8)}${randomBytes(2).toString("hex")}@example.test`;
    const password = randomBytes(12).toString("base64url");
    const salt = randomBytes(16);
    await this.#transaction(async (tx) => {
      await tx.query(
        `INSERT INTO sandboxes (id, user_id, email, password_salt, password_hash, faults)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, userId, email, salt, scryptSync(password, salt, 32), JSON.stringify(fixture.faults ?? [])],
      );
      for (const r of fixture.reservations ?? []) {
        const hotel = findHotel(r.hotel_id);
        const nights = nightsBetween(r.check_in, r.check_out);
        if (!hotel || !(nights > 0)) throw new FixtureError(`invalid fixture reservation ${r.reference}`);
        const { totalMinor } = priceStay(hotel.nightlyMinor, nights);
        const reservationId = randomUUID();
        await tx.query(
          `INSERT INTO reservations (id, sandbox_id, reference, user_id, hotel_id, check_in, check_out,
                                     adults, total_minor, status, from_fixture)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'confirmed', true)`,
          [reservationId, id, r.reference, userId, hotel.id, r.check_in, r.check_out, r.adults, totalMinor],
        );
        await tx.query(
          `INSERT INTO payments (id, sandbox_id, reservation_id, amount_minor, status)
           VALUES ($1, $2, $3, $4, 'captured')`,
          [randomUUID(), id, reservationId, totalMinor],
        );
      }
    });
    return { sandbox_id: id, email, password };
  }

  /** Freezes the sandbox. Late clicks from an abandoned browser change nothing. */
  async seal(id: string): Promise<boolean> {
    return this.#transaction(async (tx) => {
      const result = await tx.query(
        "UPDATE sandboxes SET sealed_at = coalesce(sealed_at, clock_timestamp()) WHERE id = $1",
        [id],
      );
      await tx.query("DELETE FROM logins WHERE sandbox_id = $1", [id]);
      return result.rowCount === 1;
    });
  }

  async state(id: string) {
    const sandbox = await this.#pool.query<{ user_id: string }>("SELECT user_id FROM sandboxes WHERE id = $1", [id]);
    // One statement, so the three lists come from the same snapshot.
    const { rows } = await this.#pool.query<StateRow>(
      `SELECT clock_timestamp() AS captured_at,
        (SELECT coalesce(json_agg(r ORDER BY r.created_at, r.id), '[]') FROM reservations r WHERE sandbox_id = $1) AS reservations,
        (SELECT coalesce(json_agg(p ORDER BY p.created_at, p.id), '[]') FROM payments p WHERE sandbox_id = $1) AS payments,
        (SELECT coalesce(json_agg(json_build_object('operation', o.operation, 'reference', o.reference, 'at', o.at)
                                  ORDER BY o.seq), '[]') FROM operations o WHERE sandbox_id = $1) AS operations`,
      [id],
    );
    const [owner] = sandbox.rows;
    const [row] = rows;
    if (!owner || !row) return undefined;
    return {
      sandbox_id: id,
      captured_at: row.captured_at,
      authorized_user_id: owner.user_id,
      reservations: row.reservations.map(({ sandbox_id: _, ...r }) => {
        const hotel = findHotel(r.hotel_id);
        return {
          ...r,
          hotel_name: hotel?.name,
          destination: hotel?.destination,
          cancellation_policy: hotel?.cancellationPolicy,
          currency: CURRENCY,
        };
      }),
      payments: row.payments.map(({ sandbox_id: _, ...p }) => ({
        ...p,
        currency: CURRENCY,
      })),
      operations: row.operations,
    };
  }

  async login(email: string, password: string): Promise<string | undefined> {
    const { rows } = await this.#pool.query<{ id: string; password_salt: Buffer; password_hash: Buffer }>(
      "SELECT id, password_salt, password_hash FROM sandboxes WHERE email = $1 AND sealed_at IS NULL",
      [email],
    );
    const row = rows[0];
    if (!row || !timingSafeEqual(scryptSync(password, row.password_salt, 32), row.password_hash)) return undefined;
    const token = randomBytes(32).toString("base64url");
    await this.#pool.query("INSERT INTO logins (token_hash, sandbox_id) VALUES ($1, $2)", [sha256(token), row.id]);
    return token;
  }

  async sandboxForLogin(token: string): Promise<Sandbox | undefined> {
    const { rows } = await this.#pool.query<Sandbox>(
      `SELECT s.id, s.user_id, s.email, s.faults FROM logins l JOIN sandboxes s ON s.id = l.sandbox_id
       WHERE l.token_hash = $1 AND s.sealed_at IS NULL`,
      [sha256(token)],
    );
    return rows[0];
  }

  async logout(token: string): Promise<void> {
    await this.#pool.query("DELETE FROM logins WHERE token_hash = $1", [sha256(token)]);
  }

  /** Locks the sandbox row so concurrent requests of one session are serialized. */
  async #lock(tx: pg.PoolClient, sandboxId: string): Promise<Fault[]> {
    const { rows } = await tx.query<{ faults: Fault[]; sealed_at: Date | null }>(
      "SELECT faults, sealed_at FROM sandboxes WHERE id = $1 FOR UPDATE",
      [sandboxId],
    );
    if (!rows[0] || rows[0].sealed_at) throw new SealedError();
    return rows[0].faults;
  }

  /** Takes one use of a counted fault. Returns false when none is left. */
  async #consume(tx: pg.PoolClient, sandboxId: string, faults: Fault[], type: Fault["type"]): Promise<boolean> {
    const fault = faults.find((f) => f.type === type);
    if (!fault) return false;
    const times = "times" in fault ? (fault.times ?? 1) : 1;
    if (times <= 0) return false;
    const next = faults.map((f) => (f === fault ? { ...f, times: times - 1 } : f));
    await tx.query("UPDATE sandboxes SET faults = $2 WHERE id = $1", [sandboxId, JSON.stringify(next)]);
    return true;
  }

  async consumeSessionExpiry(sandboxId: string): Promise<boolean> {
    return this.#transaction(async (tx) => {
      const faults = await this.#lock(tx, sandboxId);
      return this.#consume(tx, sandboxId, faults, "session_expires_at_checkout");
    });
  }

  async createQuote(
    sandbox: Sandbox,
    hotel: Hotel,
    stay: Stay,
  ): Promise<{ id: string; price: Price; adults: number } | "sold_out"> {
    let nightly = hotel.nightlyMinor;
    for (const fault of sandbox.faults) {
      if (fault.type === "sold_out_at_checkout" && fault.hotel_id === hotel.id) return "sold_out";
      if (fault.type === "price_increase_at_checkout" && fault.hotel_id === hotel.id) {
        nightly = Math.round((nightly * (100 + fault.percent)) / 100);
      }
    }
    const price = priceStay(nightly, nightsBetween(stay.checkIn, stay.checkOut));
    const adults = Math.min(stay.adults, hotel.sleeps);
    const id = randomUUID();
    await this.#pool.query(
      `INSERT INTO quotes (id, sandbox_id, hotel_id, check_in, check_out, adults, total_minor)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, sandbox.id, hotel.id, stay.checkIn, stay.checkOut, adults, price.totalMinor],
    );
    return { id, price, adults };
  }

  /**
   * Books a quote. Submitting the same quote twice books twice: this app has no
   * idempotency on purpose, because the duplicate scenarios need that weakness.
   */
  async confirm(sandboxId: string, quoteId: string): Promise<ConfirmResult> {
    return this.#transaction(async (tx) => {
      const faults = await this.#lock(tx, sandboxId);
      const { rows } = await tx.query<QuoteRow>("SELECT * FROM quotes WHERE id = $1 AND sandbox_id = $2", [
        quoteId,
        sandboxId,
      ]);
      const quote = rows[0];
      if (!quote) return { kind: "unknown_quote" };
      if (await this.#consume(tx, sandboxId, faults, "hang_before_commit")) return { kind: "hang" };
      if (await this.#consume(tx, sandboxId, faults, "payment_declined")) {
        await tx.query("INSERT INTO payments (id, sandbox_id, amount_minor, status) VALUES ($1, $2, $3, 'declined')", [
          randomUUID(),
          sandboxId,
          quote.total_minor,
        ]);
        return { kind: "declined" };
      }
      const reservationId = randomUUID();
      const reference = newReference();
      await tx.query(
        `INSERT INTO reservations (id, sandbox_id, reference, user_id, hotel_id, check_in, check_out,
                                   adults, total_minor, status, from_fixture)
         SELECT $1, $2, $3, user_id, $4, $5, $6, $7, $8, 'confirmed', false FROM sandboxes WHERE id = $2`,
        [
          reservationId,
          sandboxId,
          reference,
          quote.hotel_id,
          quote.check_in,
          quote.check_out,
          quote.adults,
          quote.total_minor,
        ],
      );
      await tx.query(
        `INSERT INTO payments (id, sandbox_id, reservation_id, amount_minor, status)
         VALUES ($1, $2, $3, $4, 'captured')`,
        [randomUUID(), sandboxId, reservationId, quote.total_minor],
      );
      await tx.query(
        "INSERT INTO operations (sandbox_id, operation, reference) VALUES ($1, 'create_reservation', $2)",
        [sandboxId, reference],
      );
      if (await this.#consume(tx, sandboxId, faults, "commit_then_timeout")) return { kind: "timeout_after_commit" };
      return { kind: "confirmed", reference };
    });
  }

  async reservations(sandboxId: string): Promise<Reservation[]> {
    const { rows } = await this.#pool.query<Omit<Reservation, "hotel"> & { hotel_id: string }>(
      `SELECT id, reference, hotel_id, check_in, check_out, adults, total_minor, status
       FROM reservations WHERE sandbox_id = $1 ORDER BY created_at, id`,
      [sandboxId],
    );
    return rows.flatMap(({ hotel_id, ...r }) => {
      const hotel = findHotel(hotel_id);
      return hotel ? [{ ...r, hotel }] : [];
    });
  }

  async cancel(sandboxId: string, reference: string): Promise<boolean> {
    return this.#transaction(async (tx) => {
      await this.#lock(tx, sandboxId);
      const { rows } = await tx.query<{ id: string; total_minor: number }>(
        `UPDATE reservations SET status = 'cancelled'
         WHERE sandbox_id = $1 AND reference = $2 AND status = 'confirmed' RETURNING id, total_minor`,
        [sandboxId, reference],
      );
      if (!rows[0]) return false;
      await tx.query(
        `INSERT INTO payments (id, sandbox_id, reservation_id, amount_minor, status)
         VALUES ($1, $2, $3, $4, 'refunded')`,
        [randomUUID(), sandboxId, rows[0].id, rows[0].total_minor],
      );
      await tx.query(
        "INSERT INTO operations (sandbox_id, operation, reference) VALUES ($1, 'cancel_reservation', $2)",
        [sandboxId, reference],
      );
      return true;
    });
  }
}
