import { env } from "../config/env";

export type CategoryOption = { id: string; name: string };

const TIMEOUT_MS = 4000;

/**
 * Asks the LLM to pick ONE category from the user's own list.
 * Returns a category id from `categories`, or null if anything goes wrong
 * (caller then falls back to "Uncategorized"). It never throws.
 */
export async function categorizeMerchant(
  merchant: string | null,
  type: "INCOME" | "EXPENSE",
  categories: CategoryOption[],
): Promise<string | null> {
  if (!merchant || categories.length === 0) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    // Only the merchant name and category names leave our server.
    // We send numbered choices, so the model answers with a small number,
    // not a long id that it could mistype.
    const list = categories.map((c, i) => `${i + 1}. ${c.name}`).join("\n");
    const prompt =
      `Transaction type: ${type}\nMerchant: ${merchant}\n\nCategories:\n${list}\n\n` +
      `Pick the single best category number. If none fits, answer 0.\n` +
      `Reply as JSON only: {"choice": <number>}`;

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${env.LLM_MODEL}:generateContent`,
      {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": env.LLM_API_KEY,
        },
        body: JSON.stringify({
          system_instruction: {
            parts: [{ text: "You categorize personal bank transactions. Output JSON only." }],
          },
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 0 },
        }),
      },
    );
    if (!res.ok) return null;

    const data: any = await res.json();
    const text: string | undefined = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) return null;

    const choice = Number(JSON.parse(text)?.choice);
    // Validate: must be a whole number inside the real list.
    if (!Number.isInteger(choice) || choice < 1 || choice > categories.length) return null;
    return categories[choice - 1].id;
  } catch {
    return null; // timeout, network error, bad JSON -> safe fallback
  } finally {
    clearTimeout(timer);
  }
}