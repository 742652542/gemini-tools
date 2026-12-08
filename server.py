from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from pydantic import BaseModel
import base64
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeoutError
from typing import Dict, Optional, Literal
import uvicorn
import json
import random
import uuid
import os
import time
import glob
import hashlib
import mimetypes
import re
import ntpath
from urllib.parse import unquote
from datetime import datetime, timedelta
import subprocess
from collections import deque
import asyncio
import httpx
import boto3
from botocore.client import Config
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.requests import Request
from upload_cloud_proxy import UploadCloudProxyValue, configure_socks_upload, proxy_settings, upload_proxies

# pip install fastapi uvicorn pydantic httpx boto3
# pip install "uvicorn[standard]" fastapi

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE_DIR, "config.json")


def load_app_config(config_path: Optional[str] = None) -> dict:
    target_path = config_path or CONFIG_PATH
    try:
        with open(target_path, encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError) as e:
        print(f"Error loading app configuration: {e}")
        return {}


def build_public_url(object_name: str, s3_config: Optional[dict] = None) -> Optional[str]:
    target_s3_config = s3_config or APP_CONFIG.get("s3", {})
    public_base_url = target_s3_config.get("public_base_url")
    if not public_base_url:
        return None
    return f"{public_base_url.rstrip('/')}/{object_name.lstrip('/')}"


APP_CONFIG = load_app_config()
s3_config = APP_CONFIG.get('s3', {})


def get_s3_provider_configs(app_config: Optional[dict] = None) -> list[dict]:
    target_app_config = app_config or APP_CONFIG
    target_s3_config = target_app_config.get("s3", {})
    providers = target_s3_config.get("providers")
    if isinstance(providers, list) and providers:
        return providers
    if target_s3_config.get("endpoint_url"):
        return [target_s3_config]
    return []


def get_upload_timeout_seconds(app_config: Optional[dict] = None, action: str = "generate_image") -> int:
    target_app_config = app_config or APP_CONFIG
    target_s3_config = target_app_config.get("s3", {})
    if action == "generate_video":
        return int(target_s3_config.get("video_upload_timeout_seconds", 120) or 120)
    return int(target_s3_config.get("upload_timeout_seconds", 30) or 30)


def is_aliyun_oss_endpoint(endpoint_url: Optional[str]) -> bool:
    return bool(endpoint_url and "aliyuncs.com" in endpoint_url)


def get_s3_client_options(s3_settings: Optional[dict] = None, timeout_seconds: int = 30) -> dict:
    target_s3_config = s3_settings or s3_config
    endpoint_url = target_s3_config.get("endpoint_url")
    verify_setting = target_s3_config.get("ca_bundle") or target_s3_config.get("verify", True)

    # boto3 的 verify 支持布尔值或 CA 证书文件路径。配置文件里的字符串布尔值
    # 也在这里归一化，默认始终开启 HTTPS 证书校验。
    if isinstance(verify_setting, str):
        normalized_verify = verify_setting.strip().lower()
        if normalized_verify in {"true", "1", "yes", "on"}:
            verify_setting = True
        elif normalized_verify in {"false", "0", "no", "off"}:
            verify_setting = False

    if is_aliyun_oss_endpoint(endpoint_url):
        return {
            "region_name": "cn-hangzhou",
            "verify": verify_setting,
            "config": Config(
                s3={"addressing_style": "virtual"},
                request_checksum_calculation="when_required",
                connect_timeout=timeout_seconds,
                read_timeout=timeout_seconds,
            ),
        }

    return {
        "region_name": "ap-southeast-1",
        "verify": verify_setting,
        "config": Config(
            s3={"addressing_style": "path"},
            connect_timeout=timeout_seconds,
            read_timeout=timeout_seconds,
        ),
    }


def create_s3_client(provider: dict, timeout_seconds: int, upload_cloud_proxy=None):
    client_options = get_s3_client_options(provider, timeout_seconds)
    proxies = upload_proxies(provider, upload_cloud_proxy)
    client_options['config'] = client_options['config'].merge(Config(proxies=proxies))
    client = boto3.client(
        's3',
        aws_access_key_id=provider.get('access_key_id'),
        aws_secret_access_key=provider.get('secret_access_key'),
        endpoint_url=provider.get('endpoint_url'),
        region_name=client_options['region_name'],
        verify=client_options['verify'],
        config=client_options['config']
    )
    return configure_socks_upload(client, proxies)


def upload_file_with_timeout(s3_client, file_path: str, bucket_name: str, object_name: str, timeout_seconds: int):
    with ThreadPoolExecutor(max_workers=1) as executor:
        future = executor.submit(s3_client.upload_file, file_path, bucket_name, object_name)
        future.result(timeout=timeout_seconds)

# Only explicitly declared project routes are exposed.
app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None, redirect_slashes=False)


@app.middleware("http")
async def reject_unsafe_request_paths(request: Request, call_next):
    raw_path = request.scope.get("raw_path", b"").decode("ascii", errors="replace")
    path = unquote(raw_path or request.url.path)
    # Reject traversal before routing, including encoded and double-encoded forms.
    if ("\\" in path or "%" in path or ":" in path
            or any(ord(char) < 32 or ord(char) == 127 for char in path)
            or any(part in {".", ".."} for part in path.split("/"))):
        return JSONResponse(status_code=400, content={"detail": "Invalid request path"})
    return await call_next(request)

DEBUG = False
@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError):
    # Never reflect raw bodies or validation inputs back to the caller.
    return JSONResponse(status_code=422, content={"detail": "Invalid request parameters"})

# === 配置：路径 ===
# Preserve the existing working-directory storage locations, pinned at startup.
STORAGE_BASE_DIR = os.path.abspath(os.curdir)
RESULTS_DIR = os.path.join(STORAGE_BASE_DIR, "task_results")
FILES_DIR = os.path.join(STORAGE_BASE_DIR, "task_files")
WAIT_DIR = os.path.join(STORAGE_BASE_DIR, "task_wait")  # 排队任务保持扁平结构，方便排序

WINDOWS_DEVICE_NAMES = {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"} | {
    f"{prefix}{number}" for prefix in ("COM", "LPT") for number in "123456789¹²³"
}


def validate_identifier(value: str) -> str:
    if (not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value)
            or value.upper() in WINDOWS_DEVICE_NAMES):
        raise HTTPException(status_code=400, detail="Invalid identifier")
    return value


def validate_file_path_parts(parts, *, allow_absolute: bool = False):
    """Reject traversal, Windows device names, streams and control characters."""
    for part in parts:
        if not isinstance(part, str) or not part or "%" in part:
            raise HTTPException(status_code=400, detail="Invalid file path")
        normalized = part.replace("\\", "/")
        drive, _ = ntpath.splitdrive(part)
        if not allow_absolute and (drive or normalized.startswith("/")):
            raise HTTPException(status_code=400, detail="Invalid file path")
        if drive and (os.name != "nt" or not ntpath.isabs(part) or drive.startswith("\\")):
            raise HTTPException(status_code=400, detail="Invalid file path")
        for component in normalized.split("/"):
            if not component or (drive and component == drive):
                continue
            stem = component.split(".", 1)[0].rstrip(" ").upper()
            if (component in {".", ".."} or component.endswith((".", " "))
                    or stem in WINDOWS_DEVICE_NAMES
                    or any(ord(c) < 32 or c in '<>:"|?*' or ord(c) == 127 for c in component)):
                raise HTTPException(status_code=400, detail="Invalid file path")


def validate_local_media_path(path: str) -> str:
    # Download paths remain client-selected, as required by the existing workflow.
    # Absolute arguments and shell=False keep filenames from becoming commands/options.
    validate_file_path_parts((path,), allow_absolute=True)
    return os.path.abspath(path)


def safe_path(root: str, *parts: str, allow_absolute: bool = False) -> str:
    """Validate before filesystem access, then confine resolved paths to a trusted root."""
    validate_file_path_parts(parts, allow_absolute=allow_absolute)
    resolved_root = os.path.realpath(root)
    candidate = os.path.realpath(os.path.join(root, *parts))
    try:
        contained = os.path.commonpath([resolved_root, candidate]) == resolved_root
    except ValueError:
        contained = False
    if not contained or candidate == resolved_root:
        raise HTTPException(status_code=400, detail="File path outside allowed directory")
    return candidate


for directory in [RESULTS_DIR, FILES_DIR, WAIT_DIR]:
    if not os.path.exists(directory):
        os.makedirs(directory)

def _file_sha256(file_path: str) -> str:
    digest = hashlib.sha256()
    with open(file_path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _kill_process_tree(process: subprocess.Popen):
    if process.poll() is not None:
        return

    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=15,
            )
        except Exception as e:
            print(f"Failed to kill process tree for PID {process.pid}: {e}")
    else:
        try:
            process.kill()
        except Exception as e:
            print(f"Failed to kill process PID {process.pid}: {e}")

def process_gemini_watermark(image_path: str) -> bool:
    """Try legacy watermark removal first, then default profile, then force mode."""
    original_data = None
    try:
        with open(image_path, "rb") as f:
            original_data = f.read()
        original_hash = hashlib.sha256(original_data).hexdigest()

        # attempts = [
        #     ("legacy", ["GeminiWatermarkTool", "--legacy", "--no-banner", "-i", image_path, "-o", image_path]),
        #     ("default", ["GeminiWatermarkTool", "--no-banner", image_path]),
        #     ("force", ["GeminiWatermarkTool", "--no-banner", "--force", "-i", image_path, "-o", image_path]),
        # ]
        attempts = [
            ("default", ["GeminiWatermarkToolPython", "--no-banner", image_path])
        ]

        for profile, command in attempts:
            if profile != "legacy":
                with open(image_path, "wb") as f:
                    f.write(original_data)

            try:
                process = subprocess.Popen(command)
                returncode = process.wait(timeout=60)
                result = subprocess.CompletedProcess(command, returncode)
            except subprocess.TimeoutExpired:
                print(f"GeminiWatermarkTool timeout ({profile}) after 60s: {image_path}")
                _kill_process_tree(process)
                result = None
            except Exception as e:
                print(f"Failed to execute GeminiWatermarkTool ({profile}): {e}")
                result = None

            if result and result.returncode == 0 and _file_sha256(image_path) != original_hash:
                print(f"Watermark processing successful ({profile}): {image_path}")
                return True

            print(f"Watermark processing not successful ({profile}), trying fallback if available: {image_path}")

        with open(image_path, "wb") as f:
            f.write(original_data)
        return False
    except Exception as e:
        print(f"Watermark processing exception: {e}")
        if original_data is not None:
            try:
                with open(image_path, "wb") as f:
                    f.write(original_data)
            except Exception as restore_error:
                print(f"Failed to restore original image after watermark exception: {restore_error}")
        return False

# === 请求体模型 ===
class TaskRequest(BaseModel):
    action: Literal["", "generate_image", "generate_text", "generate_video"]
    prompt: str
    source: str = "gemini"
    model: str
    image: Optional[object] = None
    video: Optional[object] = None
    targetRatio: Optional[str] = None
    ratios: Optional[object] = None
    client_id: Optional[str] = None
    upload_cloud: Literal["aliyuncs", "idrivee2"] = "idrivee2"
    upload_cloud_proxy: UploadCloudProxyValue = None


class MediaFetchError(Exception):
    pass


def normalize_media_items(value: object) -> list:
    if value is None:
        return []

    values = value if isinstance(value, list) else [value]
    return [
        item for item in values
        if item is not None and (not isinstance(item, str) or item.strip())
    ]


def is_http_url(value: object) -> bool:
    return isinstance(value, str) and value.lower().startswith(("http://", "https://"))


async def download_media_as_data_url(url: str, media_kind: str) -> str:
    try:
        async with httpx.AsyncClient(follow_redirects=True, timeout=120.0) as client:
            response = await client.get(url)
            response.raise_for_status()

        if not response.content:
            raise MediaFetchError("empty response")

        content_type = response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if not content_type or content_type in {"application/octet-stream", "binary/octet-stream"}:
            response_url = str(getattr(response, "url", "") or url)
            content_type = (mimetypes.guess_type(response_url.split("?", 1)[0])[0] or "").lower()
        if not content_type.startswith(f"{media_kind}/"):
            raise MediaFetchError(f"unexpected content type: {content_type or 'unknown'}")

        encoded = base64.b64encode(response.content).decode("ascii")
        return f"data:{content_type};base64,{encoded}"
    except MediaFetchError:
        raise
    except Exception as e:
        raise MediaFetchError(str(e)) from e


async def prepare_task_media(images: object = None, videos: object = None) -> list:
    prepared = []
    for media_kind, values in (("video", videos), ("image", images)):
        for value in normalize_media_items(values):
            if is_http_url(value):
                prepared.append(await download_media_as_data_url(value, media_kind))
            else:
                prepared.append(value)
    return prepared

# === [新增] 辅助函数：跨日期文件夹查找文件 ===
def find_file_path(base_dir: str, task_id: str) -> Optional[str]:
    """
    在 base_dir 中查找 {task_id}.json
    策略：只检查【今天】和【昨天】的文件夹，提升性能
    """
    validate_identifier(task_id)
    target_filename = f"{task_id}.json"
    
    # 获取当前时间对象
    now = datetime.now()
    
    # 生成待检查的日期列表：[今天, 昨天]
    # 如果你想查近3天，就在 range(2) 改成 range(3)
    check_dates = []
    for i in range(2): 
        date_str = (now - timedelta(days=i)).strftime("%Y-%m-%d")
        check_dates.append(date_str)
    
    # 遍历检查
    for date_folder in check_dates:
        full_path = safe_path(base_dir, date_folder, target_filename)
        # 只要找到一个存在的，立即返回
        if os.path.isfile(full_path):
            return full_path

    # 如果这两天都没找到
    return None

def get_image_extension(image_data: bytes) -> str:
    """根据图片二进制数据的头部特征（魔数）判断图片格式，并返回相应的扩展名"""
    if image_data.startswith(b'\xff\xd8'):
        return '.jpg'
    elif image_data.startswith(b'\x89PNG\r\n\x1a\n'):
        return '.png'
    elif image_data.startswith(b'GIF87a') or image_data.startswith(b'GIF89a'):
        return '.gif'
    elif image_data.startswith(b'RIFF') and image_data[8:12] == b'WEBP':
        return '.webp'
    return '.png'  # 默认降级为 png

def upload_to_s3(file_path: str, object_name: str, action: str = "generate_image", upload_cloud: str = "idrivee2", upload_cloud_proxy=None) -> Optional[str]:
    """Upload a file to an S3 bucket and return the public URL."""
    providers = get_s3_provider_configs()
    providers = sorted(providers, key=lambda provider: provider.get("name") != upload_cloud)
    if not providers:
        print("S3 credentials are not configured. Skipping upload.")
        return None
    timeout_seconds = get_upload_timeout_seconds(action=action)

    for provider in providers:
        provider_name = provider.get("name") or provider.get("endpoint_url") or "unknown"
        if not all([
            provider.get('access_key_id'),
            provider.get('secret_access_key'),
            provider.get('endpoint_url'),
            provider.get('bucket_name'),
        ]):
            print(f"Skipping incomplete S3 provider config: {provider_name}")
            continue

        try:
            s3_client = create_s3_client(provider, timeout_seconds, upload_cloud_proxy=upload_cloud_proxy)
            upload_file_with_timeout(s3_client, file_path, provider['bucket_name'], object_name, timeout_seconds)
            public_url = build_public_url(object_name, provider)
            if not public_url:
                print(f"S3 public_base_url is not configured for provider: {provider_name}")
                continue
            print(f"Successfully uploaded {object_name} via {provider_name} to {public_url}")
            return public_url
        except FutureTimeoutError:
            print(f"Upload timed out after {timeout_seconds}s via {provider_name}, trying next provider if available.")
        except Exception as e:
            print(f"Error uploading to S3 via {provider_name}: {e}")

    return None

# === 连接与状态管理器 ===
class ConnectionManager:
    def __init__(self):
        # 存储 客户端ID -> WebSocket 对象
        self.active_connections: Dict[str, WebSocket] = {}
        # 核心：使用双端队列维护“空闲”客户端的顺序
        self.idle_queue = deque()
        # 记录哪些客户端正在忙碌，防止重复入队
        self.busy_clients = set()

    async def connect(self, websocket: WebSocket, client_id: str):
        await websocket.accept()
        self.active_connections[client_id] = websocket
        # 新上线且不在忙碌列表中的，加入空闲队列尾部
        if client_id not in self.busy_clients and client_id not in self.idle_queue:
            self.idle_queue.append(client_id)
        
        print(f"Client connected: {client_id} | Current idle queue: {list(self.idle_queue)}")
        await check_and_dispatch_task(client_id)

    def disconnect(self, client_id: str):
        if client_id in self.active_connections:
            del self.active_connections[client_id]
        # 从空闲队列中移除
        if client_id in self.idle_queue:
            self.idle_queue.remove(client_id)
        # 从忙碌集合中移除
        if client_id in self.busy_clients:
            self.busy_clients.remove(client_id)
        print(f"Client disconnected: {client_id}")

    def get_idle_client(self, specific_client_id: Optional[str] = None) -> Optional[str]:
        """
        根据轮询逻辑获取客户端
        """
        # 如果指定了 ID
        if specific_client_id:
            if specific_client_id in self.idle_queue:
                self.idle_queue.remove(specific_client_id)
                return specific_client_id
            return None 
        
        # 轮询逻辑：弹出队列第一个
        if self.idle_queue:
            return self.idle_queue.popleft()
        return None

    def mark_busy(self, client_id: str):
        self.busy_clients.add(client_id)
        # 确保它不在空闲队列中
        if client_id in self.idle_queue:
            self.idle_queue.remove(client_id)

    def mark_idle(self, client_id: str):
        """
        任务完成，回到队列尾部，等待下次轮班
        """
        if client_id in self.busy_clients:
            self.busy_clients.remove(client_id)
        
        if client_id in self.active_connections and client_id not in self.idle_queue:
            self.idle_queue.append(client_id)
            print(f"Client {client_id} is idle, returning to the end of the polling queue")

    async def send_task_payload(self, message: dict, client_id: str):
        if client_id in self.active_connections:
            ws = self.active_connections[client_id]
            try:
                # 在发送前标记忙碌（get_idle_client 已经 pop 出来了，这里双重保险）
                self.mark_busy(client_id)
                await ws.send_text(json.dumps(message))
                return True
            except Exception as e:
                print(f"Failed to send message: {e}")
                self.disconnect(client_id)
                return False
        return False

manager = ConnectionManager()

# === 辅助函数：排队逻辑 (Wait 目录保持不变) ===
def save_task_upload_cloud(task_id: str, upload_cloud: str, upload_cloud_proxy=None):
    validate_identifier(task_id)
    date_folder = datetime.now().strftime("%Y-%m-%d")
    directory = safe_path(FILES_DIR, date_folder, "upload_options")
    os.makedirs(directory, exist_ok=True)
    with open(safe_path(directory, f"{task_id}.json"), "w", encoding="utf-8") as f:
        json.dump({"upload_cloud": upload_cloud, "upload_cloud_proxy": proxy_settings(upload_cloud_proxy)}, f)


def get_task_upload_options(task_id: str) -> dict:
    validate_identifier(task_id)
    for days_ago in range(2):
        date_folder = (datetime.now() - timedelta(days=days_ago)).strftime("%Y-%m-%d")
        path = safe_path(FILES_DIR, date_folder, "upload_options", f"{task_id}.json")
        try:
            with open(path, encoding="utf-8") as f:
                settings = json.load(f)
                return {
                    "upload_cloud": settings.get("upload_cloud", "idrivee2"),
                    "upload_cloud_proxy": settings.get("upload_cloud_proxy"),
                }
        except FileNotFoundError:
            continue
    return {"upload_cloud": "idrivee2", "upload_cloud_proxy": None}


def get_task_upload_cloud(task_id: str) -> str:
    return get_task_upload_options(task_id)["upload_cloud"]


def get_waiting_count():
    return len(glob.glob(os.path.join(WAIT_DIR, "*.json")))

def save_to_queue(task_payload: dict):
    timestamp = int(time.time() * 1000)
    task_id = validate_identifier(task_payload['task_id'])
    file_path = safe_path(WAIT_DIR, f"{timestamp}_{task_id}.json")
    try:
        with open(file_path, "w", encoding="utf-8") as f:
            json.dump(task_payload, f, ensure_ascii=False, indent=2)
        print(f"Task [{task_id}] added to queue, current queue size: {get_waiting_count()}")
        return True
    except Exception as e:
        print(f"Failed to write to queue: {e}")
        return False

def pop_next_task():
    files = sorted(glob.glob(os.path.join(WAIT_DIR, "*.json")))
    if not files:
        return None
    oldest_file = safe_path(WAIT_DIR, os.path.basename(files[0]))
    try:
        with open(oldest_file, "r", encoding="utf-8") as f:
            task_data = json.load(f)
        os.remove(oldest_file)
        return task_data
    except Exception as e:
        print(f"Failed to read queue file: {e}")
        return None

async def check_and_dispatch_task(client_id: str):
    # 只有当该客户端确实在“空闲队列”里时，才触发自动调度
    if client_id not in manager.idle_queue:
        return
        
    next_task = pop_next_task()
    if next_task:
        # 因为 get_idle_client 会 pop 元素，这里我们手动从队列移除
        if client_id in manager.idle_queue:
            manager.idle_queue.remove(client_id)
            
        print(f"Circular dispatch: Sending queued task [{next_task['task_id']}] to -> {client_id}")
        success = await manager.send_task_payload(next_task, client_id)
        if not success:
            print(f"Send failed, task [{next_task['task_id']}] re-queued")
            save_to_queue(next_task)
            # 发送失败的话，disconnect 会处理清理工作

# === [新增] 辅助函数：异步推送结果到 webhook ===
async def push_result_to_ixspy(task_id: str, result_data: dict):
    """
    当任务完成后，将最终结果以与 /api/result/{task_id} 相同的格式
    推送到指定的 webhook 地址。
    """
    if DEBUG:
        return
    
    url = "https://ixspy.com/api/gemini/receive-result"
    
    # 构造与 get_task_result 相同的返回结构
    payload = {
        "status": "completed",
        "result": result_data
    }
    # print(payload)
    try:
        async with httpx.AsyncClient() as client:
            # 发送 POST 请求
            response = await client.post(url, json=payload, timeout=30.0)
            # print(response.text)
            # 检查响应状态
            if response.status_code == 200:
                print(f"Successfully pushed result to {url} (Task ID: {task_id})")
            else:
                print(f"Push to {url} failed (Task ID: {task_id}). Status code: {response.status_code}. Response: {response.text}")

    except httpx.HTTPError as e:
        print(f"Push to {url} request exception (Task ID: {task_id}): {e}")
    except Exception as e:
        print(f"Unknown error during push (Task ID: {task_id}): {e}")


async def persist_task_result_in_background(task_id: str, client_id: str, data: dict):
    if await asyncio.to_thread(save_task_result, task_id, client_id, data):
        await push_result_to_ixspy(task_id, data)


async def persist_task_file_in_background(task_id: str, data: dict):
    if await asyncio.to_thread(save_task_file, task_id, data):
        await push_result_to_ixspy(task_id, data)


# === [修改] 辅助函数：按日期保存结果 ===
def save_task_result(task_id: str, client_id: str, data: dict):
    validate_identifier(task_id)
    # 获取任务 action
    action = data.get("action", "generate_image") # 默认为图片，兼容旧代码
    
    # 确定最终 JSON 存放目录
    date_folder = datetime.now().strftime("%Y-%m-%d")
    target_dir = safe_path(RESULTS_DIR, date_folder)
    os.makedirs(target_dir, exist_ok=True)
    
    # 1. 解码并上传图片；Gemini 图片保留原始文件，不再进行去水印处理
    if action == "generate_image" and data.get("status") == "success" and "data" in data:
        raw_images = data["data"]
        cdn_urls = []

        if isinstance(raw_images, list):
            # 建立任务专用的临时图片目录
            temp_img_dir = safe_path(RESULTS_DIR, date_folder, "temp_imgs", task_id)
            os.makedirs(temp_img_dir, exist_ok=True)

            print(f"Processing images and uploading for task {task_id}")

            for idx, img_b64 in enumerate(raw_images):
                temp_file_path = None
                original_img_b64 = img_b64
                try:
                    # A. Base64 解码
                    if "," in img_b64:
                        img_b64 = img_b64.split(",")[1]
                    image_data = base64.b64decode(img_b64)
                    
                    # 动态获取扩展名
                    ext = get_image_extension(image_data)
                    temp_file_path = safe_path(RESULTS_DIR, date_folder, "temp_imgs", task_id, f"{idx}{ext}")
                    
                    # 保存为文件
                    with open(temp_file_path, "wb") as f:
                        f.write(image_data)

                    # B. 直接上传原图，不执行 process_gemini_watermark
                    object_name = f"ai/img/task_results/{date_folder}/{task_id+str(datetime.now().timestamp())}{ext}"
                    cdn_url = upload_to_s3(temp_file_path, object_name, action="generate_image", **get_task_upload_options(task_id))
                    if cdn_url:
                        cdn_urls.append(cdn_url)
                        print(f"Image {task_id+str(idx)} processed and uploaded successfully.")
                    else:
                        cdn_urls.append(original_img_b64)
                        print(f"Image {task_id+str(idx)} processed but upload failed.")

                except Exception as e:
                    cdn_urls.append(original_img_b64)
                    print(f"Image {task_id+str(idx)} processing/upload exception: {e}")
                finally:
                    if temp_file_path and os.path.exists(temp_file_path):
                        os.remove(temp_file_path)
                        # print(f"Image {task_id+str(idx)} processed but file removal failed.")
            
            # 清理临时任务文件夹
            try: os.rmdir(temp_img_dir)
            except: pass

            # 更新数据：用CDN URL列表替换base64数据
            data["data"] = cdn_urls

    # 保存最终结果 JSON
    data["client_id"] = client_id
    file_path = safe_path(RESULTS_DIR, date_folder, f"{task_id}.json")
    try:
        with open(file_path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        print(f"Task result saved: {file_path}")
        
        return True
    except Exception as e:
        print(f"Failed to save result: {e}")
        return False

def save_task_file(task_id: str, data: dict):
    validate_identifier(task_id)
    # 获取任务 action 和文件路径
    action = data.get("action", "generate_image")
    image_disk_path = data.get("file_path")
    if image_disk_path:
        image_disk_path = validate_local_media_path(image_disk_path)
    
    # 确定日期目录
    date_folder = datetime.now().strftime("%Y-%m-%d")
    target_dir = safe_path(FILES_DIR, date_folder)
    os.makedirs(target_dir, exist_ok=True)

    cdn_url = None
    
    if image_disk_path and os.path.isfile(image_disk_path):
        upload_file_path = image_disk_path
        _, file_extension = os.path.splitext(upload_file_path)
        if not file_extension:
            file_extension = ".bin"
        
        # 暂时跳过视频去水印，图片和视频均直接上传原文件。
        
        object_name = f"ai/img/task_results/{date_folder}/{task_id}{str(datetime.now().timestamp())}{file_extension}"        
        cdn_url = upload_to_s3(upload_file_path, object_name, action=action, **get_task_upload_options(task_id))

    # 更新或创建要保存的 result_data
    result_data = data
    if cdn_url:
        result_data["cdn_url"] = cdn_url
        result_data["file_type"] = "cdn_url"
        # 移除现在已多余的本地路径和base64(如果存在)
        result_data.pop("file_path", None)
        result_data.pop("files", None)
    
    # 保存任务文件记录 JSON
    file_path = safe_path(FILES_DIR, date_folder, f"{task_id}.json")
    try:
        with open(file_path, "w", encoding="utf-8") as f:
            json.dump(result_data, f, ensure_ascii=False, indent=2)
        print(f"Task file metadata saved: {file_path}")
        
        return True
    except Exception as e:
        print(f"Failed to save file metadata: {e}")
        return False


# === WebSocket 路由 ===
@app.websocket("/ws/{client_id}")
async def websocket_endpoint(websocket: WebSocket, client_id: str):
    try:
        validate_identifier(client_id)
    except HTTPException:
        await websocket.close(code=1008)
        return
    await manager.connect(websocket, client_id)
    try:
        while True:
            data = await websocket.receive_text()
            try:
                response = json.loads(data)
                if not isinstance(response, dict):
                    raise HTTPException(status_code=400, detail="Invalid message")
                if (response.get("type") == "download_complete"
                        or response.get("status") in ["success", "error"]):
                    validate_identifier(response.get("task_id"))
                    if response.get("file_path"):
                        validate_local_media_path(response["file_path"])
                
                # 心跳
                if response.get("type") == "ping":
                    await websocket.send_text(json.dumps({"type": "pong"}))
                    continue

                # 下载完成通知 -> 保存到 task_files/日期/xxx.json
                elif response.get("type") == "download_complete":
                    task_id = response.get("task_id", "Unknown")
                    # 这里假设客户端发回的 file_path 是文件名或相对路径
                    # 如果需要保存详细信息，可以直接保存整个 response
                    asyncio.create_task(persist_task_file_in_background(task_id, response))
                    continue 
                      
                # 任务完成通知 -> 保存到 task_results/日期/xxx.json
                status = response.get("status")
                if status in ["success", "error"]:
                    task_id = response.get("task_id", "Unknown")
                    print(f"[{client_id}] Task completed: {task_id} (Status: {status})")
                    asyncio.create_task(persist_task_result_in_background(task_id, client_id, response))
                    
                    manager.mark_idle(client_id)
                    await check_and_dispatch_task(client_id)
                else:
                    pass

            except (json.JSONDecodeError, HTTPException):
                await websocket.send_json({"status": "error", "message": "Invalid message parameters"})
    except WebSocketDisconnect:
        manager.disconnect(client_id)
    except Exception as e:
        print(f"WebSocket exception: {e}")
        manager.disconnect(client_id)

# === HTTP 下发任务接口 ===
@app.post("/api/ask")
async def send_task(request: TaskRequest):
    print(f"[{request.client_id}] Task received: {request.action}")
    if request.client_id:
        validate_identifier(request.client_id)
        is_continue = True
    else:
        is_continue = False
        
    action = request.action    
    if not action:
        action = "generate_image" 

    model = request.model    
    if not model:
        model = "Pro" 

    try:
        media = await prepare_task_media(request.image, request.video)
    except MediaFetchError as e:
        print(f"Failed to fetch CDN media: {e}")
        return {"status": "error", "message": "服务器获取 cdn资源失败。"}
        
    task_id = f"task_{uuid.uuid4().hex[:8]}"
    
    if action == "generate_image":
        task_payload = {
        "action": "generate_image" ,
        "is_continue": is_continue,
        "task_id": task_id,
        "model": model,
        "prompt": request.prompt,
        "source": request.source,
        "image": media
        }
        if request.source == "gemini" and isinstance(request.ratios, str) and request.ratios.strip():
            task_payload["ratios"] = request.ratios.strip()
    elif action == "generate_text":
        task_payload = {
        "action": "generate_text" ,
        "model": model,
        "is_continue": is_continue,
        "task_id": task_id,
        "prompt": request.prompt,
        "source": request.source,
        "image": media
        }
    elif action == "generate_video":
        task_payload = {
        "action": "generate_video" ,
        "model": model,
        "is_continue": is_continue,
        "task_id": task_id,
        "prompt": request.prompt,
        "source": request.source,
        "image": media,
        "targetRatio": request.targetRatio
        }    
    else:
        return {"status": "error", "message": "无效的操作"}     

    task_payload["upload_cloud"] = request.upload_cloud
    save_task_upload_cloud(task_id, request.upload_cloud, request.upload_cloud_proxy)
    target_client = manager.get_idle_client(request.client_id)

    if target_client:
        print(f"Immediate task dispatch [{task_id}] -> {target_client}")
        await manager.send_task_payload(task_payload, target_client)
        return {
            "status": "processing",
            "message": "任务已发送给客户端",
            "task_id": task_id,
            "queue_position": 0
        }
    
    else:
        print(f"All clients busy or offline, task [{task_id}] queued...")
        save_to_queue(task_payload)
        waiting_count = get_waiting_count()
        return {
            "status": "queued",
            "message": "任务已排队",
            "task_id": task_id,
            "waiting_count": waiting_count,
            "query_url": f"/api/result/{task_id}"
        }

# === [修改] 查询结果接口 ===
@app.get("/api/result/{task_id}")
async def get_task_result(task_id: str):
    # 使用新函数查找文件路径 (支持日期子文件夹)
    file_path = find_file_path(RESULTS_DIR, task_id)
    
    if file_path:
        try:
            with open(file_path, "r", encoding="utf-8") as f:
                result_data = json.load(f)
            return {"status": "completed", "result": result_data}
        except Exception:
            return {"status": "error", "message": "读取失败"}
    
    # 如果结果没找到，检查排队列表
    # (注意：Wait 目录我们保持了扁平结构，所以直接glob查找)
    queue_files = glob.glob(os.path.join(WAIT_DIR, f"*_{task_id}.json"))
    if queue_files:
        return {"status": "queued", "message": "任务正在排队中"}
        
    return {"status": "processing", "message": "任务处理中或不存在"}


@app.get("/api/files/{task_id}")
async def get_task_files(task_id: str):
    # 使用新函数在 FILES_DIR 中查找任务的JSON记录
    json_file_path = find_file_path(FILES_DIR, task_id)
    
    if json_file_path:
        try:
            # 直接返回记录了 cdn_url 的 JSON 文件内容
            with open(json_file_path, "r", encoding="utf-8") as f:
                result_data = json.load(f)
            return {"status": "completed", "result": result_data}

        except Exception as e:
            return {"status": "error", "message": "读取失败"}
    
    # 检查排队
    queue_files = glob.glob(os.path.join(WAIT_DIR, f"*_{task_id}.json"))
    if queue_files:
        return {"status": "queued", "message": "任务正在排队中"}
        
    return {"status": "processing", "message": "文件生成中或不存在"}
@app.get("/api/resources/status")
async def get_all_resources_status():
    """
    返回资源状态快照：
    - total_count: 总客户端数
    - resources: 每个客户端的具体名称与状态
    - queue_backlog: 队列积压数
    """
    resources_list = []
    
    # 遍历所有已连接的客户端
    for client_id in manager.active_connections.keys():
        # 判断状态
        if client_id in manager.busy_clients:
            status = "busy"
        elif client_id in manager.idle_queue:
            status = "idle"
        else:
            status = "connecting" # 刚刚连接尚未进入队列的状态
            
        resources_list.append({
            "resource_name": client_id,
            "status": status
        })

    return {
        "status": "success",
        "data": {
            "summary": {
                "total_connected": len(manager.active_connections),
                "total_idle": len(manager.idle_queue),
                "total_busy": len(manager.busy_clients),
                "queue_backlog": get_waiting_count()
            },
            "resources": resources_list
        }
    }

if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=9091, use_colors=False)
   
