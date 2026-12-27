import { NextRequest } from "next/server";
import { isAdmin } from "@/lib/auth";
import { listNotifications, unreadCount } from "@/lib/notifications";
import { getClientIp } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// SSE 连接上限：visitorId 是客户端自选的（前端用 crypto.randomUUID() 生成），
// 格式校验只能挡住乱填的值，挡不住伪造——真正的防线是并发上限。
// 全局上限封顶 DB 轮询总量，单 IP / 单 visitor 上限防止单点开满连接池。
const MAX_GLOBAL_CONNECTIONS = 200;
const MAX_CONNECTIONS_PER_IP = 5;
const MAX_CONNECTIONS_PER_VISITOR = 3;
// 轮询间隔 15s（原 5s）：每连接每轮两次查询，配合全局上限，
// DB 查询上限约 200 * 2 / 15 ≈ 27 qps，正常规模远低于此。
const POLL_INTERVAL_MS = 15000;

// 前端（Web / Android）生成的 visitorId 都是 randomUUID()，收紧为 UUID 格式。
const VISITOR_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 单进程 standalone 部署，模块级计数即可；多实例部署时需换共享存储。
let globalConnections = 0;
const connectionsByIp = new Map<string, number>();
const connectionsByVisitor = new Map<string, number>();

function acquireConnection(ip: string, visitorId: string | null): boolean {
  if (globalConnections >= MAX_GLOBAL_CONNECTIONS) return false;
  if ((connectionsByIp.get(ip) ?? 0) >= MAX_CONNECTIONS_PER_IP) return false;
  if (
    visitorId &&
    (connectionsByVisitor.get(visitorId) ?? 0) >= MAX_CONNECTIONS_PER_VISITOR
  ) {
    return false;
  }
  globalConnections += 1;
  connectionsByIp.set(ip, (connectionsByIp.get(ip) ?? 0) + 1);
  if (visitorId) {
    connectionsByVisitor.set(
      visitorId,
      (connectionsByVisitor.get(visitorId) ?? 0) + 1,
    );
  }
  return true;
}

function releaseConnection(ip: string, visitorId: string | null) {
  globalConnections = Math.max(0, globalConnections - 1);
  const byIp = (connectionsByIp.get(ip) ?? 1) - 1;
  if (byIp <= 0) connectionsByIp.delete(ip);
  else connectionsByIp.set(ip, byIp);
  if (visitorId) {
    const byVisitor = (connectionsByVisitor.get(visitorId) ?? 1) - 1;
    if (byVisitor <= 0) connectionsByVisitor.delete(visitorId);
    else connectionsByVisitor.set(visitorId, byVisitor);
  }
}

export async function GET(request: NextRequest) {
  let audience: "admin" | "visitor";
  let visitorId: string | undefined;
  if (await isAdmin()) {
    audience = "admin";
  } else {
    visitorId = request.nextUrl.searchParams.get("visitorId") ?? undefined;
    if (!visitorId || !VISITOR_ID_RE.test(visitorId)) {
      return new Response("unauthorized", { status: 401 });
    }
    audience = "visitor";
  }

  // IP 提取复用 ratelimit 的可信代理逻辑（TRUSTED_PROXY_SECRET），
  // 伪造 X-Real-IP / X-Forwarded-For 无法绕过单 IP 上限。
  const ip = getClientIp(request.headers);
  const visitorKey = audience === "visitor" ? (visitorId ?? null) : null;
  if (!acquireConnection(ip, visitorKey)) {
    return new Response("too many connections", {
      status: 429,
      headers: { "retry-after": "30" },
    });
  }

  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream({
    async start(controller) {
      let lastKey = "";
      let closed = false;
      let ticking = false;
      let timer: ReturnType<typeof setInterval> | null = null;
      cleanup = () => {
        if (closed) return;
        closed = true;
        if (timer) clearInterval(timer);
        releaseConnection(ip, visitorKey);
      };
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          );
        } catch {
          cleanup();
        }
      };
      const tick = async () => {
        // 防重入：DB 变慢时上一轮未完成就跳过本轮，不叠加查询。
        if (closed || ticking) return;
        ticking = true;
        try {
          const [items, unread] = await Promise.all([
            listNotifications({ audience, visitorId, take: 20 }),
            unreadCount({ audience, visitorId }),
          ]);
          const key = `${unread}:${items.map((n) => `${n.id}${n.read ? "r" : "u"}`).join(",")}`;
          if (key !== lastKey) {
            lastKey = key;
            send("snapshot", { unread, items: items.slice(0, 20) });
          } else {
            send("ping", {});
          }
        } catch (e) {
          console.error("sse tick error", e);
        } finally {
          ticking = false;
        }
      };
      request.signal.addEventListener("abort", () => {
        cleanup();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      });
      await tick();
      // 首轮 tick 期间连接可能已断开（cleanup 已释放计数），不要再挂定时器。
      if (!closed) {
        timer = setInterval(tick, POLL_INTERVAL_MS);
      }
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
