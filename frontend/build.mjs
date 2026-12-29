// 简账前端构建：esbuild 打包原生 JS，并把静态页面、样式、图表库复制到 dist/
// Tauri 的 frontendDist 指向 dist/，构建产物不手改。
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const srcDir = path.join(root, 'src');
const distDir = path.join(root, 'dist');

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(path.join(distDir, 'vendor'), { recursive: true });

await esbuild.build({
  entryPoints: [path.join(srcDir, 'js', 'main.js')],
  bundle: true,
  format: 'iife',
  target: ['chrome90', 'safari14'],
  minify: false,
  sourcemap: false,
  legalComments: 'none',
  outfile: path.join(distDir, 'bundle.js'),
});

for (const rel of ['index.html', 'styles.css', 'theme-boot.js']) {
  fs.copyFileSync(path.join(srcDir, rel), path.join(distDir, rel));
}
fs.copyFileSync(path.join(srcDir, 'vendor', 'echarts.min.js'), path.join(distDir, 'vendor', 'echarts.min.js'));
// 窗口标题栏/关于页用到的正式图标
fs.copyFileSync(path.join(root, 'assets', 'app-icon.png'), path.join(distDir, 'icon.png'));

const size = fs.statSync(path.join(distDir, 'bundle.js')).size;
console.log(`[build] bundle.js 打包完成：${size} bytes = ${(size / 1024).toFixed(1)} KB`);