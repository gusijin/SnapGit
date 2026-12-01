#!/usr/bin/env python3
"""把 README 里指向 GitHub Releases 的下载链接改成仓库内 releases/ 路径。

github → gitcode 同步 workflow 专用：GitHub 的 README 下载区统一指向
https://github.com/gusijin/SnapGit/releases/latest，同步到 GitCode 后用户
应直接从仓库 releases/ 目录下载（国内直连）。

只处理下载区（## Download / ## 下载 到下一个 ## 之间），不动 badge、CI 等其他
位置的 GitHub 链接；下载表格里的文件名按 releases/ 目录里的真实文件生成。
"""

from pathlib import Path
import re
import sys

REPO_ROOT = Path(__file__).resolve().parent.parent
RELEASES_URL = "https://github.com/gusijin/SnapGit/releases/latest"
SUFFIXES = {".exe", ".dmg", ".deb", ".appimage"}


def platform_of(name: str):
    lower = name.lower()
    if lower.endswith("-setup.exe"):
        return ("Windows", "x86（32 位）" if "x86" in lower else "x64（64 位）")
    if lower.endswith(".dmg"):
        return ("macOS", "Apple Silicon（arm64）" if "aarch64" in lower else "Intel（x86_64）")
    if lower.endswith(".deb"):
        return ("Linux", "x86_64 · deb")
    if lower.endswith(".appimage"):
        return ("Linux", "x86_64 · AppImage")
    return ("Other", "—")


def build_table(files: list[str], english: bool) -> str:
    if not files:
        return ""
    header = (
        "| Platform | Architecture | Installer |\n| --- | --- | --- |\n"
        if english
        else "| 平台 | 架构 | 安装包 |\n| --- | --- | --- |\n"
    )
    rows = []
    for name in files:
        platform, arch = platform_of(name)
        rows.append(f"| {platform} | {arch} | [`{name}`](./releases/{name}) |")
    return header + "\n".join(rows) + "\n"


def rewrite(path: Path, english: bool) -> bool:
    text = path.read_text(encoding="utf-8")
    original = text

    files = sorted(
        p.name
        for p in (REPO_ROOT / "releases").iterdir()
        if p.is_file() and p.suffix.lower() in SUFFIXES
    )
    table = build_table(files, english)

    # 链接全局替换：包括顶部「⬇ Download installers」按钮、badge 和下载章节
    text = text.replace(RELEASES_URL, "./releases")

    # 表格只处理 Download 章节：从 "## Download" / "## 下载" 到下一个 "## "
    heading = r"## Download|## 下载"
    section_re = re.compile(rf"({heading}\b)(.*?)(?=\n## |\Z)", re.S)

    def patch_section(m: re.Match) -> str:
        body = m.group(2)
        # 表格：整块替换（表头行 + 分隔行 + 后续数据行）
        table_re = re.compile(
            r"\| Platform \| Architecture \| Installer \|\n\|[^\n]+\|\n(?:\|.*\|\n?)+"
            if english
            else r"\| 平台 \| 架构 \| 安装包 \|\n\|[^\n]+\|\n(?:\|.*\|\n?)+"
        )
        if table:
            body = table_re.sub(table.rstrip("\n"), body)
        return m.group(1) + body

    text = section_re.sub(patch_section, text)

    if text == original:
        return False
    path.write_text(text, encoding="utf-8")
    return True


def main() -> int:
    changed = False
    for name, english in (("README.md", True), ("README.zh-CN.md", False)):
        path = REPO_ROOT / name
        if not path.exists():
            print(f"skip {name} (not found)")
            continue
        if rewrite(path, english):
            print(f"updated {name}")
            changed = True
        else:
            print(f"unchanged {name}")
    return 0  # 有无变更都不让 workflow 失败


if __name__ == "__main__":
    sys.exit(main())
