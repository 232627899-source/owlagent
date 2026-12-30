# Linux 桌面和系统服务共用。两个入口都先核对安装位置，再向目标复制程序。
names='app runtime owlagent.sh install.sh uninstall.sh starting.html 使用说明.txt owlagent-manifest.txt owlagent-version.json'
present() { [ -e "$1" ] || [ -L "$1" ]; }
# 旧安装留下的系统文件只认同一目录的完整配置行，注释和链接都不能表明归属。
absent_or_owned() {
  if ! present "$1"; then return 0; fi
  [ -f "$1" ] && [ ! -L "$1" ] && grep -qxF -- "$2" "$1"
}
refuse_stage() { die "无法确认 $stage 是本安装包上次留下的文件。请保留原目录，换一个空目录安装。"; }

prepare_target() {
  source_root=$1
  target_path=$2
  flavor=$3
  case "$target_path" in ''|*[[:cntrl:]]*) die "安装目录不能为空或包含控制字符。" ;; esac

  # 目标可能还不存在，也可能经由链接落在源目录内。先查最近的已有上级，避免在源里创建副本。
  nearest=$target_path
  while [ ! -d "$nearest" ]; do
    present "$nearest" && die "$nearest 不是可用的文件夹。"
    case "/$nearest/" in */../*) die "请在安装路径中写出上级文件夹的实际位置。" ;; esac
    nearest=$(dirname -- "$nearest")
  done
  physical=$(CDPATH='' cd -P -- "$nearest" && pwd)
  if [ "$nearest" != "$target_path" ] || [ "$physical" != "$source_root" ]; then
    case "$physical/" in "$source_root/"*) die "安装位置不能在解压目录里面。请另选目录，或直接在解压目录安装。" ;; esac
  fi
  mkdir -p -- "$target_path" || die "建不了文件夹 ${target_path}。"
  root=$(CDPATH='' cd -P -- "$target_path" && pwd)
  case "$root" in *[[:cntrl:]]*) die "安装目录的实际路径含有控制字符。" ;; esac
  [ "$root" != / ] || die "不能安装到系统根目录。"
  if [ "$root" != "$source_root" ]; then
    case "$source_root/" in "$root/"*) die "安装目录不能包含解压目录。" ;; esac
    case "$root/" in "$source_root/"*) die "安装位置不能在解压目录里面。" ;; esac
  fi
  if [ "$flavor" = server ]; then
    case "$root" in *[!A-Za-z0-9/._-]*) die "系统服务的实际安装路径含有不支持的字符。" ;; esac
  fi

  stage=$root/.owlagent-install
  mark=$root/owlagent-server-install
  if [ "$flavor" = desktop ] && present "$mark"; then
    die "$root 里装的是系统服务，请用 sudo owlagentctl 管理。"
  fi
  for dir in "$root/data" "$root/cert"; do
    if present "$dir" && { [ -L "$dir" ] || [ ! -d "$dir" ]; }; then die "$dir 需要是普通目录，请先检查数据和证书位置。"; fi
  done
  for file in "$root/cert/README.txt" "$mark"; do
    if present "$file" && { [ -L "$file" ] || [ ! -f "$file" ]; }; then die "$file 不是普通文件，已停止安装。"; fi
  done
  [ "$root" != "$source_root" ] || return 0
  if [ -L "$source_root/cert" ] || [ -L "$source_root/cert/README.txt" ] || [ ! -f "$source_root/cert/README.txt" ]; then
    die "解压目录缺少 cert/README.txt 或该文件指向其他位置。请从原安装包重新解压。"
  fi
  if command -v flock >/dev/null 2>&1; then
    exec 9<"$root"
    flock -n 9 || die "正在向 $root 安装，请等上一次结束后再试。"
  fi
  if present "$stage"; then
    [ -d "$stage" ] && [ ! -L "$stage" ] || refuse_stage
  elif present "$root/app" && present "$root/owlagent-version.json"; then
    die "$root 里已经装过 OwlAgent。要更新到这个版本，请运行：\"$root/owlagent.sh\" upgrade <新安装包>。数据会保留。"
  fi
  for file in "$root"/* "$root"/.[!.]* "$root"/..?*; do
    present "$file" || continue
    name=${file##*/}
    case "$name" in data|cert|owlagent-server-install|.owlagent-install) continue ;; esac
    if [ -d "$stage" ]; then
      for part in $names; do
        if [ "$name" = "$part" ]; then continue 2; fi
      done
    fi
    die "$root 里已经有别的文件（${name}），请换一个文件夹。"
  done
  if [ -d "$stage" ]; then
    # 断电后，已经挪到位的程序留在原处。先核对所有组件，不能只看临时文件夹的名字。
    "$source_root/runtime/node/bin/node" "$source_root/app/deploy/linux/check-install-stage.mjs" "$source_root" "$root" $names || refuse_stage
  fi
}

copy_programs() {
  [ "$root" != "$source_root" ] || return 0
  if [ -d "$stage" ]; then
    say "上次没有安装完，已核对程序文件，继续安装。"
  else
    say "正在复制程序到 $root ……"
    mkdir -- "$stage" || die "在 $root 里建不了文件夹，请检查磁盘空间和权限。"
    for item in $names; do
      if [ "$flavor" = server ]; then set -- -R -P --preserve=mode,timestamps; else set -- -R -p; fi
      # 只清理本进程刚创建的暂存目录。绝不删除目标中已有的程序。
      cp "$@" -- "$source_root/$item" "$stage/" || { rm -rf -- "$stage"; die "没有复制完，请检查磁盘空间。这次复制的文件已经清掉，腾出空间后重新运行同一条命令即可。"; }
    done
  fi
  sync -f "$stage" 2>/dev/null || sync || :
  mkdir -p "$root/cert"
  if ! present "$root/cert/README.txt"; then
    cp -- "$source_root/cert/README.txt" "$root/cert/" || die "证书说明没有复制完，请检查磁盘空间后重新运行。"
  fi
  for item in $names; do
    present "$stage/$item" || continue
    if present "$root/$item"; then die "安装期间 $root/$item 已经出现，原文件已保留。"; fi
    mv -- "$stage/$item" "$root/$item" || die "没有安装完，请重新运行同一条命令。"
  done
}

finish_copy() {
  if [ "$root" != "$source_root" ]; then rmdir -- "$stage" || die "程序已复制，临时目录还有其他文件，请检查 ${stage}。"; fi
}

# 应用程序菜单的 Exec 字段还要转义百分号和反斜线。安装和卸载使用同样的写法。
quote() { printf '%s' "$1" | sed -e 's/\\/\\\\\\\\/g' -e 's/["`$]/\\\\&/g' -e 's/%/%%/g'; }
