import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,readdirSync,statSync} from 'node:fs';
import {join,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// React 版控制台构建链：root 固定为本目录，产物落 apps/web/dist（纯静态文件，随仓库提交）。
// web/public 只放不带哈希的 PWA 静态文件（manifest、主屏图标），不放脚本；脚本一律经 src/ 打包。
const webRoot=fileURLToPath(new URL('.',import.meta.url));
const swEntry=fileURLToPath(new URL('./src/sw.js',import.meta.url));
const notSw=(re)=>(id)=>id!==swEntry&&re.test(id);
const productVersion=JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8')).version;
const walk=(dir,base='')=>readdirSync(join(dir,base)).flatMap((name)=>statSync(join(dir,base,name)).isDirectory()?walk(dir,join(base,name)):join(base,name).split(sep).join('/'));

// PWA：产物写完后把产品版本、构建指纹和预缓存清单写进 dist/sw.js。
// 指纹取全部产物（sw.js 自身除外）的内容，任何一个文件变化都会让 sw.js 变化，浏览器据此发现新版本并重新预缓存。
const pwa=()=>({
  name:'mesh-pwa',
  apply:'build',
  closeBundle(){
    const dist=join(webRoot,'dist');
    const files=walk(dist).filter((name)=>name!=='sw.js').sort();
    const hash=createHash('sha256').update(`${productVersion}\n`);
    for(const name of files)hash.update(name).update(readFileSync(join(dist,name)));
    const file=join(dist,'sw.js');
    writeFileSync(file,readFileSync(file,'utf8')
      .replaceAll('__MESH_PRODUCT_VERSION__',productVersion)
      .replaceAll('__MESH_BUILD_ID__',hash.digest('hex').slice(0,10))
      .replaceAll('__MESH_PRECACHE_MANIFEST__',JSON.stringify(files)));
  },
});

// 第一帧先画 index.html 里定好的底色：样式表留在 <head> 里，浏览器要等它下载完才肯画，那段时间是一片白。
// 挪到 <body> 开头就只挡住后面的内容，页面脚本仍然等样式表就绪才执行。
const paintFirst=()=>({
  name:'mesh-paint-first',
  apply:'build',
  transformIndexHtml:{
    order:'post',
    handler(html){
      const sheets=[];
      const rest=html.replace(/\s*(<link rel="stylesheet"[^>]*>)/g,(_,tag)=>{sheets.push(tag);return '';});
      return rest.replace('<body>',()=>['<body>',...sheets].join('\n'));
    },
  },
});

export default defineConfig({
  root:webRoot,
  base: './',
  publicDir:'public',
  define:{__MESH_PRODUCT_VERSION__:JSON.stringify(productVersion)},
  plugins:[react(),tailwindcss(),paintFirst(),pwa()],
  resolve:{alias:{'@':fileURLToPath(new URL('./src',import.meta.url))}},
  build:{
    outDir:'dist',
    sourcemap:false,
    rollupOptions:{
      input:{
        main:fileURLToPath(new URL('./index.html',import.meta.url)),
        sw:fileURLToPath(new URL('./src/sw.js',import.meta.url)),
      },
      output:{
        entryFileNames:(chunkInfo)=>chunkInfo.name==='sw'?'sw.js':'assets/[name]-[hash].js',
        codeSplitting:{
          groups:[
            {name:'vendor',test:notSw(/node_modules/),tags:['$initial'],priority:20},
            {name:'app',test:notSw(/apps[\\/]web[\\/]src[\\/]/),tags:['$initial'],priority:15},
            // 首屏用不到、两页以上共用的组件和模型合成一个文件，切页时不必零碎地下载十几个
            {name:'shared',test:notSw(/node_modules|apps[\\/]web[\\/]src[\\/]/),minShareCount:2,priority:10},
          ],
        },
      },
    },
  },
  server:{
    // 本地开发时把接口代理到本机 daemon 的控制台端口（apps/web/server 默认 127.0.0.1:9910）
    proxy:{
      '/api':'http://127.0.0.1:9910',
      '/healthz':'http://127.0.0.1:9910',
    },
  },
});
