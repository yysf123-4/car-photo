import express from "express";
import multer from "multer";
import { fal } from "@fal-ai/client";
import sharp from "sharp";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import crypto from "crypto";
import dotenv from "dotenv";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

if (!process.env.FAL_KEY) {
  console.error("[启动失败] 缺少 FAL_KEY 环境变量");
  process.exit(1);
}
fal.config({ credentials: process.env.FAL_KEY });

const app = express();
const PORT = process.env.PORT || 3000;

// 上传配置
const upload = multer({
  dest: path.join(__dirname, "uploads"),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!/^image\/(jpeg|jpg|png|webp|heic)$/i.test(file.mimetype)) {
      return cb(new Error("仅支持 JPG / PNG / WEBP / HEIC 图片"));
    }
    cb(null, true);
  },
});

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));
app.use("/output", express.static(path.join(__dirname, "output")));

// ============================================================
// 预设场景库
// ============================================================
const SCENE_PRESETS = {
  showroom: {
    name: "高端展厅",
    prompt:
      "the car parked inside a luxury modern car showroom, polished marble floor with soft reflections, large glass windows in the background, bright clean overhead spotlights, professional automotive photography, photorealistic",
  },
  garage: {
    name: "私人车库",
    prompt:
      "the car parked inside a clean private garage, concrete floor, warm overhead lighting, tool cabinets blurred in the background, cinematic automotive photography, photorealistic",
  },
  outdoor_lot: {
    name: "户外停车场",
    prompt:
      "the car parked on an outdoor parking lot at golden hour, soft sunset light from the side, blurred trees and buildings in the background, professional automotive photography, photorealistic",
  },
  exhibition: {
    name: "汽车展馆",
    prompt:
      "the car displayed at an auto exhibition hall, dark glossy floor, dramatic spotlights from above, blurred crowd in the background, professional auto show photography, photorealistic",
  },
  street_night: {
    name: "城市夜景",
    prompt:
      "the car parked on a city street at night, wet asphalt with light reflections, blurred neon city lights in the background, cinematic night photography, photorealistic",
  },
  warehouse: {
    name: "工业风车库",
    prompt:
      "the car parked inside a large industrial warehouse, polished concrete floor, exposed steel beams, dramatic side lighting, cinematic automotive photography, photorealistic",
  },
};

// ============================================================
// 内存任务表 (服务重启会丢失，但 _pending_*.json 可做恢复)
// ============================================================
const tasks = new Map();
const TASK_TTL = 30 * 60 * 1000; // 30 分钟自动清理

function createTask() {
  const taskId = crypto.randomUUID();
  tasks.set(taskId, {
    id: taskId,
    status: "uploading",
    progress: "准备中...",
    url: null,
    error: null,
    createdAt: Date.now(),
    requestId: null,
  });
  return taskId;
}

// 定期清理过期任务
setInterval(() => {
  const cutoff = Date.now() - TASK_TTL;
  for (const [id, task] of tasks) {
    if (task.createdAt < cutoff) tasks.delete(id);
  }
}, 5 * 60 * 1000);

// ============================================================
// 水印
// ============================================================
async function addWatermark(imageBuffer) {
  const meta = await sharp(imageBuffer).metadata();
  const width = meta.width || 1024;
  const height = meta.height || 768;

  const fontSize = Math.max(28, Math.round(height * 0.028));
  const padding = Math.round(fontSize * 0.5);
  const text = "实车实拍，背景为展示效果";
  const textWidth = Math.round(text.length * fontSize * 1.05);
  const bgWidth = textWidth + padding * 2;
  const bgHeight = fontSize + padding * 2;

  const svg = `
  <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
    <rect x="${width - bgWidth - 20}" y="${height - bgHeight - 20}"
          width="${bgWidth}" height="${bgHeight}"
          rx="6" ry="6"
          fill="black" fill-opacity="0.55"/>
    <text x="${width - bgWidth - 20 + padding}"
          y="${height - bgHeight - 20 + padding + fontSize * 0.8}"
          font-family="Microsoft YaHei, PingFang SC, sans-serif"
          font-size="${fontSize}"
          fill="white">${text}</text>
  </svg>`;

  return sharp(imageBuffer)
    .composite([{ input: Buffer.from(svg), blend: "over" }])
    .jpeg({ quality: 92 })
    .toBuffer();
}

// ============================================================
// 异步任务处理核心
// ============================================================
async function processTask(taskId, inputPath, sceneId, customPrompt) {
  const task = tasks.get(taskId);
  if (!task) return;

  const scene = SCENE_PRESETS[sceneId];
  const prompt = customPrompt || scene?.prompt || "professional automotive photography, photorealistic";
  const sceneName = scene?.name || "自定义";

  try {
    // ---- 步骤 1：压缩 + 上传 ----
    task.status = "uploading";
    task.progress = "正在压缩图片...";

    const t0 = Date.now();
    const origSize = fs.statSync(inputPath).size;
    console.log(`[${taskId}] [1/3] 压缩上传 (原始 ${(origSize / 1024 / 1024).toFixed(2)} MB)`);

    const compressedBuffer = await sharp(inputPath)
      .rotate()
      .resize({ width: 1536, height: 1536, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 90 })
      .toBuffer();

    // 原图已读入内存，可以清理上传临时文件
    fs.unlink(inputPath, () => {});

    const compressedMeta = await sharp(compressedBuffer).metadata();
    console.log(`[${taskId}] 压缩后 ${(compressedBuffer.length / 1024).toFixed(1)} KB, ${compressedMeta.width}x${compressedMeta.height}`);

    task.progress = "正在上传到 AI 服务...";
    const blob = new Blob([compressedBuffer]);
    const imageUrl = await fal.storage.upload(blob);
    console.log(`[${taskId}] ✓ 上传完成 (${((Date.now() - t0) / 1000).toFixed(1)}s)`);

    // ---- 步骤 2：提交 + 轮询 ----
    task.status = "processing";
    task.progress = "正在提交 AI 任务...";

    const t1 = Date.now();
    console.log(`[${taskId}] [2/3] IC-Light v2 [${sceneName}]: ${prompt.substring(0, 80)}...`);

    const submitted = await fal.queue.submit("fal-ai/iclight-v2", {
      input: {
        image_url: imageUrl,
        prompt,
        negative_prompt:
          "different car, modified car, changed paint color, distorted wheels, fake logo, low quality, blurry, deformed",
        num_inference_steps: 28,
        guidance_scale: 5,
        num_images: 1,
        output_format: "jpeg",
      },
    });

    const requestId = submitted.request_id;
    task.requestId = requestId;
    console.log(`[${taskId}] 📌 request_id: ${requestId}`);

    // 持久化 pending，方便崩了抢救
    const pendingFile = path.join(__dirname, "output", `_pending_${requestId}.json`);
    fs.writeFileSync(
      pendingFile,
      JSON.stringify(
        { requestId, sceneId, prompt, inputImageUrl: imageUrl, submittedAt: new Date().toISOString() },
        null,
        2
      )
    );

    // 轮询状态
    const POLL_INTERVAL = 5000;
    const MAX_WAIT = 300_000; // 5 分钟
    let lastStatus = "";
    let printedLogs = 0;
    const waitStart = Date.now();

    while (true) {
      if (Date.now() - waitStart > MAX_WAIT) {
        throw new Error(`AI 处理超时 (${MAX_WAIT / 1000}s)，request_id: ${requestId}`);
      }

      let status;
      try {
        status = await fal.queue.status("fal-ai/iclight-v2", { requestId, logs: true });
      } catch (e) {
        console.log(`[${taskId}] ⚠️ 状态查询失败，5s 后重试: ${e.message}`);
        await new Promise((r) => setTimeout(r, POLL_INTERVAL));
        continue;
      }

      const elapsed = Math.floor((Date.now() - t1) / 1000);
      if (status.status !== lastStatus) {
        console.log(`[${taskId}] [${elapsed}s] 状态: ${status.status}`);
        lastStatus = status.status;
      }
      task.progress = `AI 生成中 [${status.status}]，已等待 ${elapsed} 秒...`;

      if (Array.isArray(status.logs) && status.logs.length > printedLogs) {
        for (let i = printedLogs; i < status.logs.length; i++) {
          console.log(`[${taskId}] [fal] ${status.logs[i].message}`);
        }
        printedLogs = status.logs.length;
      }

      if (status.status === "COMPLETED") break;
      if (status.status === "FAILED") {
        throw new Error(`AI 任务失败: ${JSON.stringify(status)}`);
      }

      await new Promise((r) => setTimeout(r, POLL_INTERVAL));
    }

    console.log(`[${taskId}] ✓ AI 生成完成 (${((Date.now() - t1) / 1000).toFixed(1)}s)`);

    // ---- 步骤 3：下载结果 + 水印 ----
    task.progress = "正在下载结果...";

    const relit = await fal.queue.result("fal-ai/iclight-v2", { requestId });
    const outputUrl = relit.data?.images?.[0]?.url;
    if (!outputUrl) {
      console.error(`[${taskId}] fal 返回异常:`, JSON.stringify(relit).substring(0, 500));
      throw new Error("AI 未返回图片链接");
    }

    console.log(`[${taskId}] [3/3] 下载并加水印: ${outputUrl.substring(0, 80)}...`);

    const resp = await fetch(outputUrl);
    if (!resp.ok) throw new Error(`下载结果失败: HTTP ${resp.status}`);
    const rawBuffer = Buffer.from(await resp.arrayBuffer());

    task.progress = "正在添加水印...";
    const watermarked = await addWatermark(rawBuffer);

    const outputName = `${sceneId}_${Date.now()}.jpg`;
    const outputPath = path.join(__dirname, "output", outputName);
    fs.writeFileSync(outputPath, watermarked);

    // 清理 pending
    fs.unlink(pendingFile, () => {});

    const totalTime = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`[${taskId}] ✅ 完成! 总耗时 ${totalTime}s → ${outputName}\n`);

    task.status = "completed";
    task.progress = `生成完成，耗时 ${totalTime} 秒`;
    task.url = `/output/${outputName}`;
  } catch (err) {
    console.error(`[${taskId}] ❌ 失败:`, err.message);
    task.status = "failed";
    task.progress = "处理失败";
    task.error = err.message || "未知错误";
  }
}

// ============================================================
// 路由
// ============================================================

// 获取场景列表
app.get("/api/scenes", (_req, res) => {
  const list = Object.entries(SCENE_PRESETS).map(([id, v]) => ({ id, name: v.name }));
  res.json(list);
});

// 提交生成任务（异步，立即返回）
app.post("/api/generate", upload.single("photo"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "未收到图片" });

  const { sceneId, customPrompt } = req.body;
  const inputPath = req.file.path;
  const taskId = createTask();

  // 不 await，后台异步跑
  processTask(taskId, inputPath, sceneId, customPrompt);

  console.log(`[${taskId}] 📤 新任务提交，场景: ${sceneId || "自定义"}`);
  res.json({ ok: true, taskId });
});

// 轮询任务状态
app.get("/api/status/:taskId", (req, res) => {
  const task = tasks.get(req.params.taskId);
  if (!task) return res.status(404).json({ error: "任务不存在或已过期" });

  res.json({
    status: task.status,
    progress: task.progress,
    url: task.url,
    error: task.error,
    requestId: task.requestId,
  });
});

// 健康检查
app.get("/health", (_req, res) => res.json({ ok: true }));

// 抢救接口
app.get("/api/recover/:requestId", async (req, res) => {
  const { requestId } = req.params;
  try {
    console.log(`\n[抢救] request_id=${requestId}`);

    const status = await fal.queue.status("fal-ai/iclight-v2", { requestId });
    console.log(`[抢救] 状态: ${status.status}`);

    if (status.status !== "COMPLETED") {
      return res.json({ ok: false, status: status.status, message: `任务状态为 ${status.status}，无法抢救` });
    }

    const result = await fal.queue.result("fal-ai/iclight-v2", { requestId });
    const outputUrl = result.data?.images?.[0]?.url;
    if (!outputUrl) {
      return res.json({ ok: false, message: "结果中没有图片", raw: result });
    }

    console.log(`[抢救] 下载: ${outputUrl}`);
    const resp = await fetch(outputUrl);
    const rawBuffer = Buffer.from(await resp.arrayBuffer());
    const watermarked = await addWatermark(rawBuffer);

    const outputName = `recovered_${requestId.substring(0, 8)}_${Date.now()}.jpg`;
    const outputPath = path.join(__dirname, "output", outputName);
    fs.writeFileSync(outputPath, watermarked);
    console.log(`[抢救] ✓ 已保存: ${outputName}\n`);

    res.json({ ok: true, url: `/output/${outputName}`, originalUrl: outputUrl });
  } catch (err) {
    console.error("[抢救失败]", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`\n🚗 二手车换场景服务已启动`);
  console.log(`浏览器打开： http://localhost:${PORT}\n`);
});
