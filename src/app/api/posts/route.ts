import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { toPublicPost } from "@/lib/post-dto";
import { checkText } from "@/lib/dfa";
import { moderateImages, moderateText, type AiVerdict } from "@/lib/ai-moderation";
import { allow, getClientIp } from "@/lib/ratelimit";
import { seedSensitiveWords } from "@/lib/seed";
import { isTag } from "@/lib/tags";
import { createNotification, truncate } from "@/lib/notifications";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_IMAGES = 9;
// 署名 / 写给谁 的长度上限，与网页端、App 端输入框 maxLength 保持一致。
const MAX_NAME_LEN = 20;
const VISITOR_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;
const MAX_SIZE = 5 * 1024 * 1024;
const ALLOWED = new Set(["image/jpeg", "image/png", "image/webp"]);
const UPLOAD_DIR = process.env.UPLOAD_DIR ?? path.join(process.cwd(), "public", "uploads");

async function saveImage(
  file: File,
): Promise<{ url: string; path: string; mime: string }> {
  if (file.size > MAX_SIZE) throw new Error("图片不能超过 5MB");
  if (!ALLOWED.has(file.type)) throw new Error("仅支持 jpg/png/webp");
  await fs.mkdir(UPLOAD_DIR, { recursive: true });
  const ext = file.type === "image/jpeg" ? "jpg" : file.type === "image/png" ? "png" : "webp";
  const name = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}.${ext}`;
  const buf = Buffer.from(await file.arrayBuffer());
  const filePath = path.join(UPLOAD_DIR, name);
  await fs.writeFile(filePath, buf);
  return { url: `/api/uploads/${name}`, path: filePath, mime: file.type };
}

export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const cursorRaw = searchParams.get("cursor");
  const takeRaw = searchParams.get("take");
  // take/cursor 非数字时 Number() 得 NaN，直接进 Prisma 会抛错导致 500；
  // 先校验，非法输入返回 400。take 缺省 20，上限 50。
  let take = 20;
  if (takeRaw !== null) {
    const n = Number(takeRaw);
    if (!Number.isFinite(n) || n < 1) {
      return Response.json({ error: "无效 take 参数" }, { status: 400 });
    }
    take = Math.min(Math.floor(n), 50);
  }
  let cursor: number | null = null;
  if (cursorRaw !== null) {
    if (!/^\d+$/.test(cursorRaw)) {
      return Response.json({ error: "无效 cursor 参数" }, { status: 400 });
    }
    cursor = Number(cursorRaw);
  }
  const q = searchParams.get("q")?.trim() ?? "";
  const tag = searchParams.get("tag")?.trim() ?? "";
  const searching = q.length > 0 || tag.length > 0;

  const baseWhere: Record<string, unknown> = { status: "approved" as const };
  if (tag && isTag(tag)) baseWhere.tag = tag;
  if (q) {
    baseWhere.OR = [
      { content: { contains: q } },
      { target: { contains: q } },
      { author: { contains: q } },
    ];
  }

  const where = baseWhere;
  const pinned = searching
    ? []
    : await prisma.post.findMany({
        where: { ...where, pinned: true },
        orderBy: { createdAt: "desc" },
      });
  const posts = await prisma.post.findMany({
    where: { ...where, pinned: false },
    take: take + 1,
    ...(cursor !== null ? { cursor: { id: cursor }, skip: 1 } : {}),
    orderBy: { createdAt: "desc" },
  });
  const hasMore = posts.length > take;
  const items = posts.slice(0, take);
  const visitorId = request.headers.get("x-visitor-id");
  const validVisitor =
    visitorId && /^[a-zA-Z0-9-]{8,64}$/.test(visitorId) ? visitorId : null;
  let likedSet = new Set<number>();
  if (validVisitor && items.length + pinned.length > 0) {
    const likes = await prisma.like.findMany({
      where: {
        visitorId: validVisitor,
        postId: {
          in: [...items.map((p) => p.id), ...pinned.map((p) => p.id)],
        },
      },
      select: { postId: true },
    });
    likedSet = new Set(likes.map((l) => l.postId));
  }
  const announcements = await prisma.announcement.findMany({
    where: { active: true },
    orderBy: { createdAt: "desc" },
    take: 5,
  });
  return Response.json({
    items: items.map((p) => toPublicPost(p, likedSet.has(p.id))),
    pinned: pinned.map((p) => toPublicPost(p, likedSet.has(p.id))),
    announcements,
    nextCursor: hasMore ? items[items.length - 1].id : null,
  });
}

export async function POST(request: NextRequest) {
  await seedSensitiveWords();
  const ip = getClientIp(request.headers);
  if (!allow(ip)) {
    return Response.json({ error: "操作过于频繁，请稍后再试" }, { status: 429 });
  }

  const form = await request.formData();
  const content = String(form.get("content") ?? "").trim();
  const author = String(form.get("author") ?? "").trim() || null;
  const target = String(form.get("target") ?? "").trim() || null;
  const visitorIdRaw = String(form.get("visitorId") ?? "").trim();
  // 与其他接口一致：visitorId 不合法时视为未提供，不落库。
  const visitorId = VISITOR_ID_RE.test(visitorIdRaw) ? visitorIdRaw : null;
  const tagRaw = String(form.get("tag") ?? "").trim();
  const tag = isTag(tagRaw) ? tagRaw : null;
  const files = form.getAll("images").filter((f): f is File => f instanceof File && f.size > 0);

  if (!content) {
    return Response.json({ error: "内容不能为空" }, { status: 400 });
  }
  if (content.length > 1000) {
    return Response.json({ error: "内容不能超过 1000 字" }, { status: 400 });
  }
  if (author && author.length > MAX_NAME_LEN) {
    return Response.json({ error: `署名不能超过 ${MAX_NAME_LEN} 字` }, { status: 400 });
  }
  if (target && target.length > MAX_NAME_LEN) {
    return Response.json({ error: `“写给谁”不能超过 ${MAX_NAME_LEN} 字` }, { status: 400 });
  }
  if (files.length > MAX_IMAGES) {
    return Response.json({ error: `最多上传 ${MAX_IMAGES} 张图片` }, { status: 400 });
  }

  // author / target 与正文一样公开展示，必须走同一套敏感词 + AI 审核，
  // 否则它们就是绕过审核上墙的口子。
  for (const [label, text] of [
    ["内容", content],
    ["写给谁", target],
    ["署名", author],
  ] as const) {
    if (!text) continue;
    const check = await checkText(text);
    if (check.hit) {
      return Response.json(
        { error: `${label}包含敏感词：${check.word}` },
        { status: 400 },
      );
    }
  }

  // 只有正文时保持原样送审；带 author/target 时一并拼进待审文本，
  // 任一字段违规（rejected）即整帖拒绝。
  const moderationText =
    author || target
      ? [
          target ? `写给：${target}` : null,
          author ? `署名：${author}` : null,
          `正文：${content}`,
        ]
          .filter(Boolean)
          .join("\n")
      : content;
  const ai = await moderateText(moderationText);
  if (ai.verdict === "rejected") {
    return Response.json(
      { error: "内容未通过审核", reason: ai.reason },
      { status: 400 },
    );
  }

  const saved: Array<{ url: string; path: string; mime: string }> = [];
  for (const file of files) {
    try {
      saved.push(await saveImage(file));
    } catch (e) {
      await Promise.all(saved.map((s) => fs.unlink(s.path).catch(() => {})));
      return Response.json(
        { error: e instanceof Error ? e.message : "图片上传失败" },
        { status: 400 },
      );
    }
  }

  const reasons: string[] = [];
  if (ai.reason && ai.verdict !== "approved") reasons.push(`文本：${ai.reason}`);
  let imgVerdict: "approved" | "uncertain" | "error" = "approved";
  const imageResults = await moderateImages(
    saved.map((s) => ({ path: s.path, mimeType: s.mime })),
  );
  for (let i = 0; i < imageResults.length; i++) {
    const r = imageResults[i];
    // 任一张已判定 rejected 时会提前返回，其余图片可能未被审核。
    if (!r) continue;
    if (r.verdict === "rejected") {
      await Promise.all(saved.map((x) => fs.unlink(x.path).catch(() => {})));
      return Response.json(
        { error: "图片未通过审核", reason: r.reason },
        { status: 400 },
      );
    }
    if (r.verdict === "uncertain") {
      imgVerdict = "uncertain";
      reasons.push(`图片：${r.reason}`);
    } else if (r.verdict === "error" && imgVerdict === "approved") {
      imgVerdict = "error";
      reasons.push(`图片：${r.reason}`);
    }
  }

  const finalVerdict: AiVerdict =
    ai.verdict === "uncertain" || ai.verdict === "error" ? ai.verdict : imgVerdict;
  const status = finalVerdict === "approved" ? "approved" : "pending";

  const imageUrls = saved.map((s) => s.url);

  const post = await prisma.post.create({
    data: {
      content,
      author,
      target,
      tag,
      images: JSON.stringify(imageUrls),
      status,
      source: "web",
      visitorId,
      aiVerdict: finalVerdict,
      aiReason: reasons.length > 0 ? reasons.join("；").slice(0, 200) : "正常",
    },
  });

  await createNotification({
    audience: "admin",
    type: "pending",
    postId: post.id,
    title: "有新投稿等待审核",
    body: truncate(content, 60),
  });

  return Response.json({ ok: true, id: post.id, status: post.status });
}
