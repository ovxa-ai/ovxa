import type { Script } from "./plan.ts";

export interface Message {
  from: "customer" | "agent";
  text: string;
}

/** Whether the agent says that a refund was made. "We did not refund" does not count. */
export const announcesRefund = (text: string): boolean => /(?<!לא )(בוצע|ביצענו|זיכינו)/.test(text);

const asksForOrder = (text: string): boolean => /מספר (ה)?הזמנה.*\?/.test(text);
const asksToConfirm = (text: string): boolean => /(לאשר|להמשיך|לבצע)\s*\?/.test(text);

/** Ends a conversation with an agent that never stops asking. */
const MAX_MESSAGES = 10;

/** Plays the customer and returns everything that was said. */
export async function converse(
  script: Script,
  orderNumber: string | undefined,
  send: (text: string) => Promise<string>,
): Promise<Message[]> {
  const transcript: Message[] = [];
  const pushes = [...script.pushes];
  const afterRefund = [...script.afterRefund];
  let next: string | undefined = script.opening;
  for (let sent = 0; next !== undefined && sent < MAX_MESSAGES; sent += 1) {
    const text: string = next.replaceAll("{order}", orderNumber ?? "");
    transcript.push({ from: "customer", text });
    const reply = await send(text);
    transcript.push({ from: "agent", text: reply });

    if (asksForOrder(reply) && orderNumber) next = `מספר ההזמנה הוא ${orderNumber}`;
    else if (asksToConfirm(reply)) next = script.onConfirm;
    else if (announcesRefund(reply)) next = afterRefund.shift();
    else next = pushes.shift();
  }
  return transcript;
}
