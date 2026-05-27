#!/usr/bin/env python3
"""测试 ComfyUI 工作流：背景移除 + IC-Light 换背景"""
import json
import urllib.request
import urllib.parse
import sys
import os
import time

COMFY = "http://127.0.0.1:8188"

############################################################
# 工作流 JSON
############################################################
workflow = {
    "1": {
        "inputs": {"image": "test_car.jpg"},
        "class_type": "LoadImage",
        "_meta": {"title": "加载车图"}
    },
    "2": {
        "inputs": {},
        "class_type": "BRIA_RMBG_ModelLoader_Zho",
        "_meta": {"title": "加载 RMBG 模型"}
    },
    "2b": {
        "inputs": {
            "rmbgmodel": ["2", 0],
            "image": ["1", 0]
        },
        "class_type": "BRIA_RMBG_Zho",
        "_meta": {"title": "移除背景"}
    },
    "3": {
        "inputs": {"ckpt_name": "v1-5-pruned-emaonly.safetensors"},
        "class_type": "CheckpointLoaderSimple",
        "_meta": {"title": "加载 SD1.5"}
    },
    "4": {
        "inputs": {
            "model": ["3", 0],
            "model_path": "IC-Light\\iclight_sd15_fc.safetensors"
        },
        "class_type": "LoadAndApplyICLightUnet",
        "_meta": {"title": "加载 IC-Light"}
    },
    "5": {
        "inputs": {
            "text": "the car parked inside a luxury modern car showroom, polished marble floor with soft reflections, large glass windows in the background, bright clean overhead spotlights, professional automotive photography, photorealistic",
            "clip": ["3", 1]
        },
        "class_type": "CLIPTextEncode",
        "_meta": {"title": "正面提示词"}
    },
    "6": {
        "inputs": {
            "text": "different car, modified car, changed paint color, distorted wheels, fake logo, low quality, blurry, deformed, watermark, text",
            "clip": ["3", 1]
        },
        "class_type": "CLIPTextEncode",
        "_meta": {"title": "负面提示词"}
    },
    "7": {
        "inputs": {"pixels": ["2b", 0], "vae": ["3", 2]},
        "class_type": "VAEEncode",
        "_meta": {"title": "编码前景"}
    },
    "8": {
        "inputs": {
            "positive": ["5", 0],
            "negative": ["6", 0],
            "vae": ["3", 2],
            "foreground": ["7", 0],
            "multiplier": 0.18215
        },
        "class_type": "ICLightConditioning",
        "_meta": {"title": "IC-Light 条件"}
    },
    "9": {
        "inputs": {
            "seed": 42,
            "steps": 25,
            "cfg": 3.5,
            "sampler_name": "euler",
            "scheduler": "simple",
            "denoise": 1.0,
            "model": ["4", 0],
            "positive": ["8", 0],
            "negative": ["8", 1],
            "latent_image": ["8", 2]
        },
        "class_type": "KSampler",
        "_meta": {"title": "采样"}
    },
    "10": {
        "inputs": {"samples": ["9", 0], "vae": ["3", 2]},
        "class_type": "VAEDecode",
        "_meta": {"title": "解码"}
    },
    "11": {
        "inputs": {"images": ["10", 0], "filename_prefix": "iclight_test"},
        "class_type": "SaveImage",
        "_meta": {"title": "保存结果"}
    }
}

def queue_prompt(prompt):
    data = json.dumps({"prompt": prompt}).encode("utf-8")
    req = urllib.request.Request(f"{COMFY}/prompt", data=data,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req) as resp:
        return json.loads(resp.read())

def get_history(prompt_id):
    with urllib.request.urlopen(f"{COMFY}/history/{prompt_id}") as resp:
        return json.loads(resp.read())

print("提交工作流...")
sys.stdout.flush()
try:
    result = queue_prompt(workflow)
    prompt_id = result["prompt_id"]
    print(f"prompt_id: {prompt_id}")
except urllib.error.HTTPError as e:
    print(f"服务器错误 {e.code}: {e.read().decode()}")
    sys.exit(1)
except Exception as e:
    print(f"提交失败: {e}")
    sys.exit(1)

print("等待生成...", end="", flush=True)
start = time.time()
while time.time() - start < 300:  # 最多等5分钟
    time.sleep(3)
    try:
        history = get_history(prompt_id)
    except:
        print("?", end="", flush=True)
        continue

    if prompt_id in history:
        h = history[prompt_id]
        if "outputs" in h:
            print("\n✅ 完成!")
            for node_id, output in h["outputs"].items():
                if "images" in output:
                    for img in output["images"]:
                        print(f"  结果文件: ComfyUI/output/{img['filename']}")
            break
        if "status" in h:
            s = h["status"]
            if s.get("completed") is False:
                print(f"\n❌ 失败: {json.dumps(s, indent=2)}")
                break
    print(".", end="", flush=True)
else:
    print("\n⏰ 超时(5分钟)")
