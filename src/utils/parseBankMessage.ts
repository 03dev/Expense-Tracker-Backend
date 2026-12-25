// TODO: fallback key can collide for two real same-day, same-amount payments with no ref number.
// Plan: include the SMS device timestamp once the app sends it. Only Kotak + SBI formats are covered so far.
export type ParsedTxn = {
  bank: "KOTAK" | "SBI";
  type: "INCOME" | "EXPENSE";
  amount: number;
  date: Date;
  merchant: string | null;
  accountLast4: string | null;
  refNumber: string; // unique "tracking number" used for duplicate protection
};

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

const toAmount = (s: string) => parseFloat(s.replace(/,/g, ""));
const clean = (s: string) => s.replace(/\s+/g, " ").trim();

// 16/11/2026
function dateSlash(s: string): Date | null {
  const m = s.match(/(\d{2})\/(\d{2})\/(\d{4})/);
  return m ? new Date(Date.UTC(+m[3], +m[2] - 1, +m[1])) : null;
}

// 12Oct26
function dateCompact(s: string): Date | null {
  const m = s.match(/(\d{1,2})([A-Za-z]{3})(\d{2})\b/);
  if (!m) return null;
  const month = MONTHS[m[2].toLowerCase()];
  return month === undefined ? null : new Date(Date.UTC(2000 + +m[3], month, +m[1]));
}

function parseKotak(text: string): ParsedTxn | null {
  const head = text.match(
    /Kotak Bank account has been successfully (debited|credited) with Rs\.?\s*([\d,]+(?:\.\d+)?) on (\d{2}\/\d{2}\/\d{4})/i,
  );
  if (!head) return null;
  const date = dateSlash(head[3]);
  if (!date) return null;

  const merchant = text.match(/towards (.+?)\.\s*Refer/i)?.[1] ?? null;
  const mandate = text.match(/UM no\.?\s*(\S+?)\.?\s*Regards/i)?.[1] ?? null;
  const upiRef = text.match(/(?:UPI )?Ref(?:erence)?(?: No\.?)?\s*:?\s*(\d{12})\b/i)?.[1] ?? null;

  const amount = toAmount(head[2]);
  const day = date.toISOString().slice(0, 10);
  // A UPI AutoPay mandate number repeats every month, so it must be
  // combined with date + amount to stay unique per charge.
  const refNumber = upiRef ?? (mandate ? `UM:${mandate}|${day}|${amount}` : `KOTAK|${day}|${amount}`);

  return {
    bank: "KOTAK",
    type: head[1].toLowerCase() === "debited" ? "EXPENSE" : "INCOME",
    amount,
    date,
    merchant: merchant ? clean(merchant) : null,
    accountLast4: null,
    refNumber,
  };
}

function parseSbi(text: string): ParsedTxn | null {
  const m = text.match(
    /A\/c X(\d{3,4})\s*-?\s*(debited|credited) by Rs\.?\s*([\d,]+(?:\.\d+)?) on (\d{1,2}[A-Za-z]{3}\d{2})/i,
  );
  if (!m) return null;
  const date = dateCompact(m[4]);
  if (!date) return null;

  const party = text.match(/(?:transfer from|trf to|transfer to)\s+(.+?)\s+Ref No/i)?.[1] ?? null;
  const ref = text.match(/Ref No\.?\s*(\d{6,})/i)?.[1];
  if (!ref) return null;

  return {
    bank: "SBI",
    type: m[2].toLowerCase() === "credited" ? "INCOME" : "EXPENSE",
    amount: toAmount(m[3]),
    date,
    merchant: party ? clean(party) : null,
    accountLast4: m[1],
    refNumber: ref,
  };
}

/** Returns null when no rule matches (later: send to AI fallback / needs-review). */
export function parseBankMessage(text: string): ParsedTxn | null {
  return parseKotak(text) ?? parseSbi(text);
}