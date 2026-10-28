"""Per-upload proxy settings; never change process-wide proxy or socket state."""

from typing import Annotated, Literal, Optional
from urllib.parse import quote, unquote, urlsplit

from botocore.httpsession import ProxyConfiguration, URLLib3Session
from pydantic import BaseModel, BeforeValidator, Field


class UploadCloudProxy(BaseModel):
    type: Literal["socks5", "socks5h", "http", "https"] = "socks5"
    ip: str = Field(min_length=1, pattern=r"^[a-zA-Z0-9.\-:\[\]]+$")
    port: int = Field(ge=1, le=65535)
    user: str = ""
    password: str = Field(default="", alias="pass", repr=False)


UploadCloudProxyValue = Annotated[
    Optional[UploadCloudProxy],
    BeforeValidator(lambda value: None if value in (None, "", {}) else value),
]


def proxy_settings(value):
    """Convert request models to JSON-compatible settings for queued tasks."""
    if not value:
        return None
    if not isinstance(value, UploadCloudProxy):
        value = UploadCloudProxy.model_validate(value)
    return value.model_dump(by_alias=True)


def upload_proxies(provider, value=None):
    # Explicitly disable environment proxies for Aliyun and for empty settings.
    endpoint = urlsplit(provider.get("endpoint_url", "")).hostname or ""
    if provider.get("name") == "aliyuncs" or endpoint.endswith(".aliyuncs.com") or not value:
        return {}
    settings = proxy_settings(value)
    scheme = settings["type"]
    if scheme == "socks5":
        scheme = "socks5h"  # Resolve the destination through the proxy as well.
    host = settings["ip"]
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    auth = ""
    if settings["user"] or settings["pass"]:
        auth = f"{quote(settings['user'], safe='')}:{quote(settings['pass'], safe='')}@"
    url = f"{scheme}://{auth}{host}:{settings['port']}"
    return {"http": url, "https": url}


class SocksProxyConfiguration(ProxyConfiguration):
    def _fix_proxy_url(self, proxy_url):
        if proxy_url.startswith(("socks5://", "socks5h://")):
            return proxy_url
        return super()._fix_proxy_url(proxy_url)


class SocksUploadSession(URLLib3Session):
    def __init__(self, *args, proxies=None, **kwargs):
        super().__init__(*args, proxies=proxies, **kwargs)
        self._proxy_config = SocksProxyConfiguration(proxies=proxies)

    def _get_proxy_manager(self, proxy_url):
        if not proxy_url.startswith(("socks5://", "socks5h://")):
            return super()._get_proxy_manager(proxy_url)
        if proxy_url not in self._proxy_managers:
            from urllib3.contrib.socks import SOCKSProxyManager

            parsed = urlsplit(proxy_url)
            self._proxy_managers[proxy_url] = SOCKSProxyManager(
                proxy_url,
                username=unquote(parsed.username) if parsed.username is not None else None,
                password=unquote(parsed.password) if parsed.password is not None else None,
                **self._get_pool_manager_kwargs(),
            )
        return self._proxy_managers[proxy_url]

    def _get_request_target(self, url, proxy_url):
        if proxy_url and proxy_url.startswith(("socks5://", "socks5h://")):
            return self._path_url(url)
        return super()._get_request_target(url, proxy_url)


def configure_socks_upload(client, proxies):
    if not any(url.startswith(("socks5://", "socks5h://")) for url in proxies.values()):
        return client
    # Fail explicitly if SOCKS support was not installed on the deployment host.
    import socks  # noqa: F401

    old_session = client._endpoint.http_session
    config = client.meta.config
    client._endpoint.http_session = SocksUploadSession(
        verify=old_session._verify,
        proxies=proxies,
        timeout=(config.connect_timeout, config.read_timeout),
        max_pool_connections=config.max_pool_connections,
        client_cert=config.client_cert,
    )
    old_session.close()
    return client
