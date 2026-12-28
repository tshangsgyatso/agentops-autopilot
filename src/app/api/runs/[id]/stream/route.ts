import { getRun, subscribeRun } from "@/runtime/runs";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  if (!getRun(id)) return Response.json({ error: "Run not found" }, { status: 404 });

  const encoder = new TextEncoder();
  let unsubscribe = () => {};

  const stream = new ReadableStream({
    start(controller) {
      const send = (data: unknown) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
      };
      unsubscribe = subscribeRun(id, (snapshot) => {
        send({ type: "snapshot", run: snapshot });
        if (["RESOLVED", "ESCALATED", "FAILED"].includes(snapshot.state)) {
          send({ type: "done", state: snapshot.state });
          unsubscribe();
          controller.close();
        }
      });
      request.signal.addEventListener("abort", () => {
        unsubscribe();
        try {
          controller.close();
        } catch {
          // already closed
        }
      });
    },
    cancel() {
      unsubscribe();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
