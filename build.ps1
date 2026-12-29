#requires -Version 5.1
<#
简账 v2027.1.1 一键校验 / 测试 / 编译 / 打包脚本
用法：
  powershell -ExecutionPolicy Bypass -File .\build.ps1
  powershell -ExecutionPolicy Bypass -File .\build.ps1 -CheckOnly
  powershell -ExecutionPolicy Bypass -File .\build.ps1 -SkipTests -NoInstaller
  powershell -ExecutionPolicy Bypass -File .\build.ps1 -Android -Keystore '<你的发布密钥>.jks' -KeystorePass '<口令>'
#>
[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [switch]$SkipTests,
    [switch]$NoInstaller,
    [switch]$Android,
    [string]$Stage = '',
    [string]$CargoTarget = '',
    [string]$Keystore = '',
    [string]$KeystorePass = '',
    [string]$KeyAlias = 'jiancai'
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $Root

# 默认在仓库内 .build\ 下做英文路径暂存与 cargo 目标目录，不依赖本机盘符，也不写 C 盘。
if ([string]::IsNullOrWhiteSpace($Stage)) { $Stage = Join-Path $Root '.build\stage' }
if ([string]::IsNullOrWhiteSpace($CargoTarget)) { $CargoTarget = Join-Path $Root '.build\target' }

function Fail([string]$Message) { Write-Host "[失败] $Message" -ForegroundColor Red; exit 1 }
function Info([string]$Message) { Write-Host "[简账] $Message" -ForegroundColor Cyan }
function Step([string]$Message) { Write-Host ""; Write-Host "== $Message ==" -ForegroundColor White }

function Read-RootText([string]$RelativePath) {
    $full = Join-Path $Root $RelativePath
    if (-not (Test-Path -LiteralPath $full)) { Fail "缺少文件：$RelativePath" }
    return Get-Content -LiteralPath $full -Raw -Encoding UTF8
}

function Require-Tool([string]$Name, [string]$Hint) {
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $cmd) { Fail "找不到 $Name。$Hint" }
    return $cmd.Source
}

# 可选：加载本机工具链环境。把 Rust / JDK / Android SDK-NDK / NSIS / MinGW 的路径集中写在
# 一个 env.ps1 里，用环境变量 JIANS_ENV 指向它即可；不设置就按系统 PATH 里已有的工具走。
if ($env:JIANS_ENV -and (Test-Path -LiteralPath $env:JIANS_ENV)) {
    . $env:JIANS_ENV | Out-Null
}

# ---------------- 1. 版本号与文件完整性检查 ----------------
Step '校验版本与必需文件'

$versionText = Read-RootText 'VERSION.txt'
$versionMatch = [regex]::Match($versionText, '(\d{4}\.\d+\.\d+)')
if (-not $versionMatch.Success) { Fail 'VERSION.txt 中找不到版本号（例如 2027.1.1）' }
$Version = $versionMatch.Groups[1].Value
Info "目标版本：$Version"

$versionChecks = @(
    @{ Path = 'src-tauri\tauri.conf.json'; Pattern = '"version"\s*:\s*"([^"]+)"' },
    @{ Path = 'src-tauri\Cargo.toml'; Pattern = '(?m)^\s*version\s*=\s*"([^"]+)"' },
    @{ Path = 'package.json'; Pattern = '"version"\s*:\s*"([^"]+)"' },
    @{ Path = 'installer.nsi'; Pattern = '!define\s+APP_VERSION\s+"([^"]+)"' },
    @{ Path = 'src-tauri\gen\android\app\tauri.properties'; Pattern = 'tauri\.android\.versionName=([^\r\n]+)' }
)
foreach ($check in $versionChecks) {
    $text = Read-RootText $check.Path
    $match = [regex]::Match($text, $check.Pattern)
    if (-not $match.Success) { Fail "无法从 $($check.Path) 读取版本号" }
    if ($match.Groups[1].Value.Trim() -ne $Version) {
        Fail "版本号不一致：$($check.Path) = $($match.Groups[1].Value.Trim())，VERSION.txt = $Version"
    }
}
Info "版本号一致性检查通过（$($versionChecks.Count + 1) 处）"

$requiredFiles = @(
    'VERSION.txt', 'README.md', '编译指南.md', 'installer.nsi', 'frontend\build.mjs',
    'src\index.html', 'src\styles.css', 'src\theme-boot.js',
    'src\js\main.js', 'src\js\api.js', 'src\js\ui.js', 'src\js\utils.js',
    'src\vendor\echarts.min.js',
    'src-tauri\Cargo.toml', 'src-tauri\tauri.conf.json', 'src-tauri\tauri.android.conf.json',
    'src-tauri\src\main.rs', 'src-tauri\src\lib.rs', 'src-tauri\src\model.rs',
    'src-tauri\src\db.rs', 'src-tauri\src\crypto.rs', 'src-tauri\src\secrets.rs', 'src-tauri\src\sync.rs',
    'src-tauri\icons\icon.ico', 'assets\app.ico', 'assets\app-icon.png',
    'src-tauri\gen\android\app\src\main\java\com\jiancai\app\MainActivity.kt',
    'src-tauri\gen\android\app\src\main\AndroidManifest.xml'
)
foreach ($f in $requiredFiles) {
    if (-not (Test-Path -LiteralPath (Join-Path $Root $f))) { Fail "缺少必需文件：$f" }
}
Info '必需文件齐全'
if ($CheckOnly) { Info '仅检查模式，结束'; exit 0 }

# ---------------- 2. 前端打包 ----------------
Step '打包前端（原生 JS + esbuild）'
$node = Require-Tool 'node' '请安装 Node.js 20 或更高版本。'
$npm = Require-Tool 'npm' '请安装 npm。'
if (-not (Test-Path -LiteralPath (Join-Path $Root 'node_modules\esbuild'))) {
    Info '首次构建，安装前端依赖 esbuild…'
    & $npm install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { Fail 'npm install 失败' }
}
& $node (Join-Path $Root 'frontend\build.mjs')
if ($LASTEXITCODE -ne 0) { Fail '前端打包失败' }

# ---------------- 3. 同步到英文暂存目录 ----------------
Step '同步源码到英文暂存目录'
$fullRoot = [IO.Path]::GetFullPath($Root).TrimEnd('\')
$fullStage = [IO.Path]::GetFullPath($Stage).TrimEnd('\')
if ($fullStage -ieq $fullRoot) { Fail '暂存目录不能与源码根目录相同' }
if ($fullStage -match '[^\x00-\x7F]') { Fail "暂存目录不能含中文：$Stage" }
if (-not (Test-Path -LiteralPath $fullStage)) { New-Item -ItemType Directory -Path $fullStage -Force | Out-Null }
$exclude = @(
    "$fullRoot\node_modules", "$fullRoot\release", "$fullRoot\src-tauri\target", "$fullRoot\.build",
    "$fullRoot\src-tauri\gen\android\.gradle", "$fullRoot\src-tauri\gen\android\.tauri",
    "$fullRoot\src-tauri\gen\android\.kotlin", "$fullRoot\src-tauri\gen\android\build",
    "$fullRoot\src-tauri\gen\android\app\build", "$fullRoot\src-tauri\gen\android\app\src\main\jniLibs",
    "$fullRoot\src-tauri\gen\android\app\src\main\assets", "$fullRoot\dist"
)
$roboArgs = @($fullRoot, $fullStage, '/E', '/NFL', '/NDL', '/NJH', '/NP', '/XD') + $exclude
& robocopy @roboArgs | Out-Null
if ($LASTEXITCODE -ge 8) { Fail "robocopy 同步失败（退出码 $LASTEXITCODE）" }
& robocopy (Join-Path $fullRoot 'dist') (Join-Path $fullStage 'dist') /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { Fail '同步前端产物失败' }
if (-not (Test-Path -LiteralPath (Join-Path $fullStage 'node_modules\esbuild'))) {
    & robocopy (Join-Path $fullRoot 'node_modules') (Join-Path $fullStage 'node_modules') /E /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { Fail '同步 node_modules 失败' }
}
Info "源码已同步到 $Stage"
$StageSrc = Join-Path $Stage 'src-tauri'

# 修正安卓工程里 tauri-android 的 Cargo 缓存绝对路径（换机器也能编）
$settingsPath = Join-Path $Stage 'src-tauri\gen\android\tauri.settings.gradle'
$cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
$regRoot = Join-Path $cargoHome 'registry\src'
$tauriDir = Get-ChildItem -Path $regRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object {
    Get-ChildItem -Path $_.FullName -Directory -Filter 'tauri-*' -ErrorAction SilentlyContinue
} | ForEach-Object {
    Join-Path $_.FullName 'mobile\android'
} | Where-Object {
    (Test-Path -LiteralPath (Join-Path $_ 'build.gradle.kts')) -or (Test-Path -LiteralPath (Join-Path $_ 'build.gradle'))
} | Select-Object -First 1
if ($tauriDir) {
    $escaped = $tauriDir.Replace('\', '\\')
    $settingsText = "// THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.`r`ninclude ':tauri-android'`r`nproject(':tauri-android').projectDir = new File(`"$escaped`")`r`n"
    [IO.File]::WriteAllText($settingsPath, $settingsText, [Text.UTF8Encoding]::new($false))
} else {
    Info '提示：未在 Cargo 缓存找到 tauri-android，安卓构建将由 Tauri CLI 自动处理'
}

# ---------------- 4. Rust 测试 ----------------
if (-not $SkipTests) {
    Step '运行 Rust 测试'
    $cargo = Require-Tool 'cargo' '请安装 Rust 工具链。'
    $env:CARGO_TARGET_DIR = $CargoTarget
    & $cargo test --manifest-path (Join-Path $StageSrc 'Cargo.toml') --lib --target x86_64-pc-windows-gnu
    if ($LASTEXITCODE -ne 0) { Fail 'Rust 测试失败' }
    Info 'Rust 测试通过'
} else {
    Info '已跳过 Rust 测试'
}

# ---------------- 5. 编译 Windows release ----------------
Step '编译 Windows release'
$cargo = Require-Tool 'cargo' '请安装 Rust 工具链。'
$env:CARGO_TARGET_DIR = $CargoTarget
if (-not $env:CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER) {
    $env:CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER = (Require-Tool 'x86_64-w64-mingw32-gcc' '请把 MinGW-w64 加入 PATH。')
}
& $cargo build --release --manifest-path (Join-Path $StageSrc 'Cargo.toml') --target x86_64-pc-windows-gnu
if ($LASTEXITCODE -ne 0) { Fail 'Rust release 编译失败' }

$relDir = Join-Path $CargoTarget 'x86_64-pc-windows-gnu\release'
$exePath = Join-Path $relDir 'jiancai.exe'
$dllPath = Join-Path $relDir 'WebView2Loader.dll'
if (-not (Test-Path -LiteralPath $exePath)) { Fail "未找到编译产物：$exePath" }
$hasDll = Test-Path -LiteralPath $dllPath

# ---------------- 6. 整理绿色版 ----------------
Step '整理绿色版'
$releaseDir = Join-Path $Root 'release'
$portableDir = Join-Path $releaseDir '绿色版'
if (Test-Path -LiteralPath $portableDir) { Remove-Item -LiteralPath $portableDir -Recurse -Force }
New-Item -ItemType Directory -Path $portableDir -Force | Out-Null
Copy-Item -LiteralPath $exePath -Destination (Join-Path $portableDir '简账.exe') -Force
if ($hasDll) { Copy-Item -LiteralPath $dllPath -Destination (Join-Path $portableDir 'WebView2Loader.dll') -Force }
$portableZip = Join-Path $releaseDir "简账_v${Version}_绿色版.zip"
if (Test-Path -LiteralPath $portableZip) { Remove-Item -LiteralPath $portableZip -Force }
Compress-Archive -Path (Join-Path $portableDir '*') -DestinationPath $portableZip -CompressionLevel Optimal
Info "绿色版：$portableZip"

# ---------------- 7. 生成 Windows 安装包 ----------------
if (-not $NoInstaller) {
    Step '生成 Windows 安装包'
    $makensis = Require-Tool 'makensis' '请安装 NSIS 3 并把 makensis.exe 加入 PATH。'
    $nsiRel = Join-Path $Stage 'src-tauri\target\x86_64-pc-windows-gnu\release'
    New-Item -ItemType Directory -Path $nsiRel -Force | Out-Null
    Copy-Item -LiteralPath $exePath -Destination (Join-Path $nsiRel 'jiancai.exe') -Force
    if ($hasDll) { Copy-Item -LiteralPath $dllPath -Destination (Join-Path $nsiRel 'WebView2Loader.dll') -Force }
    Push-Location -LiteralPath $Stage
    try {
        & $makensis '/INPUTCHARSET' 'UTF8' 'installer.nsi'
        if ($LASTEXITCODE -ne 0) { Fail 'makensis 生成安装包失败' }
    } finally {
        Pop-Location
    }
    $builtInstaller = Join-Path $Stage '简账-安装包.exe'
    if (-not (Test-Path -LiteralPath $builtInstaller)) { Fail "未找到生成的安装包：$builtInstaller" }
    $installerOut = Join-Path $releaseDir "简账_v${Version}_安装包.exe"
    Copy-Item -LiteralPath $builtInstaller -Destination $installerOut -Force
    Info "安装包：$installerOut"
} else {
    Info '已跳过安装包'
}

# ---------------- 8. 可选：安卓 APK ----------------
if ($Android) {
    Step '编译安卓 arm64 APK'
    $cargo = Require-Tool 'cargo' '请安装 Rust 与 Tauri CLI（cargo tauri）。'
    Remove-Item Env:CARGO_TARGET_DIR -ErrorAction SilentlyContinue
    Push-Location -LiteralPath $Stage
    try {
        & cargo tauri android build --apk --target aarch64 --ci
        if ($LASTEXITCODE -ne 0) { Fail '安卓 APK 编译失败' }
    } finally {
        Pop-Location
    }
    $unsigned = Join-Path $Stage 'src-tauri\gen\android\app\build\outputs\apk\universal\release\app-universal-release-unsigned.apk'
    if (-not (Test-Path -LiteralPath $unsigned)) { Fail "未找到安卓编译产物：$unsigned" }
    $apkOut = Join-Path $releaseDir "简账_v${Version}_安卓版.apk"
    if ($Keystore -and $KeystorePass -and (Test-Path -LiteralPath $Keystore)) {
        $apksignerCmd = Get-Command 'apksigner.bat' -ErrorAction SilentlyContinue | Select-Object -First 1
        $apksigner = if ($apksignerCmd) { $apksignerCmd.Source } else {
            $candidate = Join-Path $env:ANDROID_HOME 'build-tools\37.0.0\apksigner.bat'
            if (Test-Path -LiteralPath $candidate) { $candidate } else { $null }
        }
        if (-not $apksigner) { Fail '找不到 apksigner.bat，请把 Android build-tools 加入 PATH。' }
        & $apksigner sign --ks $Keystore --ks-key-alias $KeyAlias --ks-pass "pass:$KeystorePass" --key-pass "pass:$KeystorePass" --out $apkOut $unsigned
        if ($LASTEXITCODE -ne 0) { Fail 'APK 签名失败' }
        $verifyOut = & $apksigner verify --verbose --print-certs $apkOut 2>&1
        $verifyCode = $LASTEXITCODE
        $verifyOut | Select-Object -First 12
        if ($verifyCode -ne 0) { Fail 'APK 签名校验失败' }
        Info "已签名安卓包：$apkOut"
    } else {
        Copy-Item -LiteralPath $unsigned -Destination $apkOut -Force
        Info "已生成未签名安卓包：$apkOut（未提供签名密钥参数，不能直接安装到手机）"
    }
}

Step '完成'
Info "输出目录：$releaseDir"
