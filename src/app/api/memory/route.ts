import { listMemory } from "@/memory/store";

export async function GET() {
  return Response.json({ records: listMemory() });
}
