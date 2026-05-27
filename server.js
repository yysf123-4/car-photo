import express from "express";
import multer from "multer";
import sharp from "sharp";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import crypto from "crypto";
import dotenv from "dotenv";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================
// 配置
// ============================================================
const COMFY_URL = process.env.COMFY_URL || "http://127.0.0.1:8188";
const COMFY_BASE = process.env.COMFY_BASE ||
  "C:\\Users\\86156\\ComfyUI\\ComfyUI_windows_portable\\ComfyUI";
const COMFY_INPUT = path.join(COMFY_BASE, "input");
const COMFY_OUTPUT = path.join(COMFY_BASE, "output");

const app = express();
const PORT = process.env.PORT || 3000;

// ============================================================
// 上传配置
// ============================================================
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

const NEGATIVE_PROMPT =
  "different car, modified car, changed paint color, distorted wheels, fake logo, low quality, blurry, deformed, watermark, text";

// ============================================================
// 内存任务表
// ============================================================
const tasks = new Map();
const TASK_TTL = 30 * 60 * 1000;

function createTask() {
  const taskId = crypto.randomUUID();
  tasks.set(taskId, {
    id: taskId,
    status: "uploading",
    progress: "准备中...",
    url: null,
    error: null,
    createdAt: Date.now(),
    promptId: null,
  });
  return taskId;
}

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
// ComfyUI 接口
// ============================================================
async function comfyHealthCheck() {
  try {
    const resp = await fetch(`${COMFY_URL}/system_stats`, { signal: AbortSignal.timeout(3000) });
    return resp.ok;
  } catch {
    return false;
  }
}

async function comfyUploadImage(buffer, filename) {
  const dest = path.join(COMFY_INPUT, filename);
  await fs.promises.writeFile(dest, buffer);
  console.log(`[ComfyUI] 图片已复制到 input: ${filename}`);
  return filename;
}

function buildWorkflow(imageFilename, prompt, negativePrompt) {
  return {
    "1": {
      inputs: { image: imageFilename },
      class_type: "LoadImage",
      _meta: { title: "加载车图" },
    },
    "2": {
      inputs: {},
      class_type: "BRIA_RMBG_ModelLoader_Zho",
      _meta: { title: "加载 RMBG 模型" },
    },
    "2b": {
      inputs: {
        rmbgmodel: ["2", 0],
        image: ["1", 0],
      },
      class_type: "BRIA_RMBG_Zho",
      _meta: { title: "移除背景" },
    },
    "3": {
      inputs: { ckpt_name: "v1-5-pruned-emaonly.safetensors" },
      class_type: "CheckpointLoaderSimple",
      _meta: { title: "加载 SD1.5" },
    },
    "4": {
      inputs: {
        model: ["3", 0],
        model_path: "IC-Light\\iclight_sd15_fc.safetensors",
      },
      class_type: "LoadAndApplyICLightUnet",
      _meta: { title: "加载 IC-Light" },
    },
    "5": {
      inputs: {
        text: prompt,
        clip: ["3", 1],
      },
      class_type: "CLIPTextEncode",
      _meta: { title: "正面提示词" },
    },
    "6": {
      inputs: {
        text: negativePrompt,
        clip: ["3", 1],
      },
      class_type: "CLIPTextEncode",
      _meta: { title: "负面提示词" },
    },
    "7": {
      inputs: { pixels: ["2b", 0], vae: ["3", 2] },
      class_type: "VAEEncode",
      _meta: { title: "编码前景" },
    },
    "8": {
      inputs: {
        positive: ["5", 0],
        negative: ["6", 0],
        vae: ["3", 2],
        foreground: ["7", 0],
        multiplier: 0.18215,
      },
      class_type: "ICLightConditioning",
      _meta: { title: "IC-Light 条件" },
    },
    "9": {
      inputs: {
        seed: Math.floor(Math.random() * 9007199254740991),
        steps: 25,
        cfg: 3.5,
        sampler_name: "euler",
        scheduler: "simple",
        denoise: 1.0,
        model: ["4", 0],
        positive: ["8", 0],
        negative: ["8", 1],
        latent_image: ["8", 2],
      },
      class_type: "KSampler",
      _meta: { title: "采样" },
    },
    "10": {
      inputs: { samples: ["9", 0], vae: ["3", 2] },
      class_type: "VAEDecode",
      _meta: { title: "解码" },
    },
    "11": {
      inputs: { images: ["10", 0], filename_prefix: "carphoto" },
      class_type: "SaveImage",
      _meta: { title: "保存结果" },
    },
  };
}

async function comfySubmit(workflow) {
  const resp = await fetch(`${COMFY_URL}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: workflow }),
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`ComfyUI 提交失败: HTTP ${resp.status} — ${text.substring(0, 200)}`);
  }
  const data = await resp.json();
  if (!data.prompt_id) {
    throw new Error(`ComfyUI 未返回 prompt_id: ${JSON.stringify(data)}`);
  }
  return data.prompt_id;
}

async function comfyGetHistory(promptId) {
  const resp = await fetch(`${COMFY_URL}/history/${promptId}`);
  if (!resp.ok) return null;
  return resp.json();
}

async function comfyFetchOutput(filename) {
  const resp = await fetch(
    `${COMFY_URL}/view?filename=${encodeURIComponent(filename)}&type=output`
  );
  if (!resp.ok) throw new Error(`下载结果失败: HTTP ${resp.status}`);
  return Buffer.from(await resp.arrayBuffer());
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

  let comfyInputFile = null;

  try {
    // ---- 步骤 1：压缩图片 ----
    task.status = "uploading";
    task.progress = "正在压缩图片...";

    const t0 = Date.now();
    const origSize = fs.statSync(inputPath).size;
    console.log(`[${taskId}] [1/4] 压缩图片 (原始 ${(origSize / 1024 / 1024).toFixed(2)} MB)`);

    const compressedBuffer = await sharp(inputPath)
      .rotate()
      .resize({ width: 1536, height: 1536, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 90 })
      .toBuffer();

    fs.unlink(inputPath, () => {});

    const compressedMeta = await sharp(compressedBuffer).metadata();
    console.log(`[${taskId}] 压缩后 ${(compressedBuffer.length / 1024).toFixed(1)} KB, ${compressedMeta.width}x${compressedMeta.height}`);

    // ---- 步骤 2：上传到 ComfyUI 并提交工作流 ----
    task.status = "uploading";
    task.progress = "正在提交到本地 GPU...";

    comfyInputFile = `car_${taskId.substring(0, 8)}.jpg`;
    await comfyUploadImage(compressedBuffer, comfyInputFile);

    const workflow = buildWorkflow(comfyInputFile, prompt, NEGATIVE_PROMPT);
    const promptId = await comfySubmit(workflow);
    task.promptId = promptId;

    const t1 = Date.now();
    console.log(`[${taskId}] [2/4] 已提交 ComfyUI, prompt_id: ${promptId} [${sceneName}]: ${prompt.substring(0, 80)}...`);

    // ---- 步骤 3：轮询等待 ----
    task.status = "processing";
    task.progress = "AI 生成中，已等待 0 秒...";

    const POLL_INTERVAL = 2000;
    const MAX_WAIT = 300_000;
    let lastProgress = "";

    while (true) {
      const elapsed = Math.floor((Date.now() - t1) / 1000);

      if (Date.now() - t1 > MAX_WAIT) {
        throw new Error(`AI 处理超时 (${MAX_WAIT / 1000}s)，prompt_id: ${promptId}`);
      }

      const history = await comfyGetHistory(promptId);

      if (history && history[promptId]) {
        const h = history[promptId];

        if (h.status && h.status.status_str) {
          const s = h.status.status_str;
          if (s !== lastProgress) {
            console.log(`[${taskId}] [${elapsed}s] 状态: ${s}`);
            lastProgress = s;
          }
        }

        if (h.outputs) {
          const outputImages = [];
          for (const [_nodeId, output] of Object.entries(h.outputs)) {
            if (output.images) {
              for (const img of output.images) {
                outputImages.push(img);
              }
            }
          }
          if (outputImages.length > 0) {
            const outImg = outputImages[0];
            console.log(`[${taskId}] [3/4] ✓ AI 生成完成 (${elapsed}s): ${outImg.filename}`);

            task.progress = "正在下载结果...";
            const resultBuffer = await comfyFetchOutput(outImg.filename);

            // ---- 步骤 4：加水印 ----
            task.progress = "正在添加水印...";
            const watermarked = await addWatermark(resultBuffer);

            const outputName = `${sceneId}_${Date.now()}.jpg`;
            const outputPath = path.join(__dirname, "output", outputName);
            fs.writeFileSync(outputPath, watermarked);

            // 清理 ComfyUI 临时文件
            try { fs.unlinkSync(path.join(COMFY_INPUT, comfyInputFile)); } catch {}
            try { fs.unlinkSync(path.join(COMFY_OUTPUT, outImg.filename)); } catch {}

            const totalTime = (elapsed).toFixed(0);
            console.log(`[${taskId}] [4/4] ✅ 完成! 总耗时 ${totalTime}s → ${outputName}\n`);

            task.status = "completed";
            task.progress = `生成完成，耗时 ${totalTime} 秒`;
            task.url = `/output/${outputName}`;
            return;
          }
        }

        if (h.status && h.status.completed === false) {
          const errMsg = h.status.messages?.[0]?.[1] || JSON.stringify(h.status);
          throw new Error(`ComfyUI 处理失败: ${errMsg}`);
        }
      }

      task.progress = `AI 生成中，已等待 ${elapsed} 秒...`;
      await new Promise((r) => setTimeout(r, POLL_INTERVAL));
    }
  } catch (err) {
    // 清理 ComfyUI 临时文件
    if (comfyInputFile) {
      try { fs.unlinkSync(path.join(COMFY_INPUT, comfyInputFile)); } catch {}
    }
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

// 提交生成任务
app.post("/api/generate", upload.single("photo"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "未收到图片" });

  const { sceneId, customPrompt } = req.body;
  const inputPath = req.file.path;
  const taskId = createTask();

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
    promptId: task.promptId,
  });
});

// 健康检查
app.get("/health", (_req, res) => res.json({ ok: true }));

// ============================================================
// 启动
// ============================================================
app.listen(PORT, async () => {
  console.log(`\n🚗 二手车换场景服务已启动`);
  console.log(`浏览器打开： http://localhost:${PORT}`);

  const comfyOk = await comfyHealthCheck();
  if (comfyOk) {
    console.log(`✅ 已连接到 ComfyUI: ${COMFY_URL}`);
  } else {
    console.warn(`⚠️  无法连接 ComfyUI (${COMFY_URL})，请确认 ComfyUI 已启动`);
  }
  console.log();
});
