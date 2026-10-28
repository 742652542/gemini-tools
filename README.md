# gemini-tools [![Build Status](https://travis-ci.org/arq5x/gemini.png?branch=master)](https://travis-ci.org/arq5x/gemini)

云存储上传支持 `upload_cloud` 和 `upload_cloud_proxy`，用法与部署依赖见 [上传代理说明](docs/upload-cloud-proxy.md)。

## 下载git

```bash
https://github.com/git-for-windows/git/releases/download/v2.53.0.windows.2/Git-2.53.0.2-64-bit.exe
```


## 下载vc库

```bash
https://aka.ms/vs/17/release/vc_redist.x64.exe
```


## 同步项目

```bash
git clone https://github.com/742652542/gemini-tools.git
```

## server.py 依赖安装

`server.py` 使用到的第三方 Python 依赖如下：

- `fastapi`
- `uvicorn`（建议安装 `uvicorn[standard]`）
- `pydantic`
- `httpx`
- `boto3`（会自动包含 `botocore`）

安装命令：

```bash
py -m pip install "uvicorn[standard]" fastapi pydantic httpx boto3
```

## 运行前额外要求

- 需要可执行程序 `GeminiWatermarkTool`（`server.py` 中通过 `subprocess` 调用）
- 需要项目根目录下存在 `config.json`，并包含 `s3` 配置（`access_key_id`、`secret_access_key`、`endpoint_url`、`bucket_name`）
