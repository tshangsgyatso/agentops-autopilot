import { exchangeTurnstileTicket } from "@/agents/hostedModel";
import { clientKey } from "@/runtime/rateLimit";

export async function hostedTicketFromTurnstile(
  request: Request,
  engine: string,
  turnstileToken: unknown,
): Promise<string | undefined> {
  if (engine !== "hosted") return undefined;
  const token = typeof turnstileToken === "string" ? turnstileToken : "";
  if (!token.trim()) return undefined;
  return (await exchangeTurnstileTicket(token, clientKey(request))) ?? undefined;
}
