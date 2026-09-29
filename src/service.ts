import { existsSync, readFileSync } from 'fs';
import { writeFile, mkdir } from 'fs/promises';
import { Service, Quester, Context, Logger, Dict } from 'koishi';
import uniq from 'lodash.uniq'
import { resolve } from 'path';
import { DataSource, calcRating } from './source/base';
import { DivingFish } from './source/df';
import { Lxns } from './source/lxns';
import { Config } from './index';
import koaSend from 'koa-send'
import type { } from '@koishijs/plugin-server'

interface MaimaiAlias {
  id?: number;
  alias: string;
  song_id: string;
}

export class Maimai extends Service {
  static inject = ['database', 'puppeteer', 'server'];
  logger: Logger;
  // zetarakuData: {
  //   songs: Zetaraku.MaimaiDX.Music[]
  // } = { songs: [] }
  music: DataSource.MaimaiDX.Music[] = [];
  dfHttp: Quester;
  config: Config;
  assetBase: string;
  assetPrefix: string;

  sources: DataSource[] = [];
  get preferred() {
    return this.sources.find(v => v.id === this.config.preferred);
  }

  // toDivingFishData(input: Zetaraku.MaimaiDX.Music): DivingFish.MaimaiDX.Music {
  //   const dfData = this.music.find(dfMusic => dfMusic.title === input.title && dfMusic.type.toLowerCase()[0] === input.sheets[0].type.toLowerCase()[0])
  //   // @ts-ignore
  //   let output: DivingFish.MaimaiDX.Music = {
  //     // @ts-ignore
  //     _zetaraku: input,
  //     id: dfData?.id ?? "-1",
  //     type: input.sheets[0].type === "dx" ? DivingFish.MaimaiDX.Type.DX : (
  //       input.sheets[0].type === 'std' ? DivingFish.MaimaiDX.Type.SD : DivingFish.MaimaiDX.Type.UTage
  //     ),
  //     basic_info: {
  //       title: input.songId,
  //       artist: input.artist,
  //       genre: input.category,
  //       release_date: input.releaseDate,
  //       is_new: dfData?.basic_info.is_new ?? true,
  //       from: input.category,
  //       bpm: input.bpm
  //     },
  //     level: dfData ? dfData.ds.map(v => v.toString()) : input.sheets.map(v => (v.internalLevel ?? v.level)),
  //     charts: input.sheets.map(v => ({
  //       charter: v.noteDesigner,
  //       notes: []
  //     }))
  //   }
  //   return output
  // }
  constructor(ctx: Context, config: Config) {
    super(ctx, 'maimai');
    this.logger = ctx.logger('maimai');
    this.config = config;
    const N = 10;

    this.assetPrefix = (Math.random().toString(36) + '00000000000000000').slice(2, N + 2);
    if (this.config.dev) this.assetPrefix = "dev";

    this.assetBase = `http://127.0.0.1:${ctx.server.port}/${this.assetPrefix}/`;
    this.logger.debug(this.assetBase);

    const dfHttp = ctx.http.extend({
      endpoint: config.divingFish.endpoint,
      ...config.quester
    });
    const lxHttp = ctx.http.extend({
      endpoint: config.lxns.endpoint,
      headers: {
        Authorization: config.lxns.token
      },
      ...config.quester
    });
    const df = new DivingFish(ctx, dfHttp);
    const lxns = new Lxns(ctx, lxHttp);
    this.sources.push(df);
    this.sources.push(lxns);
    this.ctx.inject(['maimai'], (ctx) => {
      this.sources.forEach(v => v.ctx = ctx);
    });
  }

  async _updateData() {
    // logger.info('fetching data from zetaraku')
    // this.zetarakuData = await this.ctx.http.get<{
    //   songs: Zetaraku.MaimaiDX.Music[]
    // }>('https://dp4p6x0xfi5o9.cloudfront.net/maimai/data.json')
    this.logger.info('fetching data from peferred data source');
    // this.final = []
    this.music = await this.musicInfo();

    // 清空现有别名数据
    await this.ctx.database.remove('maimai_alias', {});

    // 获取并存储 xray 别名
    try {
      this.logger.info('fetching data from xray alias');
      const alias = await this.ctx.http.get<{
        [key: string]: string[];
      }>(this.ctx.config.xray_alias);
      for (const key of Object.keys(alias)) {
        for (const songAlias of alias[key]) {
          await this.ctx.database.create('maimai_alias', {
            alias: songAlias,
            song_id: key
          });
        }
      }
    } catch (e) {
      this.logger.error(e);
    }

    // 获取并存储 yuzuai 别名
    try {
      this.logger.info('fetching data from yuzuai alias')
      let response = await this.ctx.http.get<{
        code: number;
        content: { Name: string; Alias: string[]; IsVotable: boolean }[]
      }>(this.config.yuzuai_alias)

      if(response.code === 0 && response.content) {
        for(const item of response.content) {
          if(item.Alias.length) {
            // 根据歌曲名称找到对应的歌曲ID
            const matchedSongs = this.music.filter(song => song.title.toLowerCase() === item.Name.toLowerCase());
            for(const song of matchedSongs) {
              for(const alias of item.Alias.filter(al => al !== item.Name)) {
                await this.ctx.database.create('maimai_alias', {
                  alias: alias,
                  song_id: song.id.toString()
                });
              }
            }
          }
        }
      }
    } catch (e) {
      this.logger.error(e)
    }
    
    this.logger.info('finished');
  }

  async updateData() {
    let time = 0;
    while (time <= 5) {
      try {
        await this._updateData();
        break;
      } catch (e) {
        this.logger.error(e);
        time++;
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }


  async musicInfo() {
    return this.preferred.list();
  }


  async getPotentialSong(name: string) {
    name = name.toString();
    // ! 注意 dx sd
    // 颜色开头去掉匹配? TODO
    // 完整名称匹配
    // 是 number, id 匹配
    // 别名匹配
    // 别名匹配: 有别名, 也有完整的歌包含此关键词(len>=2) TODO
    // 搜索匹配
    const { music } = this;
    let result: DataSource.MaimaiDX.Music[] = [];
    const fullMatch = music.filter(v => v.title === name);
    if (fullMatch.length) {
      result = fullMatch;
    }
    if (/^-?\d+$/.test(name) && music.find(v => v.id.toString() === name)) {
      result.push(music.find(v => v.id.toString() === name));
    } else {
      // 从数据库查询别名
      const aliasRecords = await this.ctx.database.get('maimai_alias', { alias: name });
      if (aliasRecords?.length) {
        result = [...result,
        ...aliasRecords.filter(v => /^-?\d+$/.test(v.song_id)).map(v => music.find(song => +v.song_id === song.id))
        ];
      }
      // if (nameAlias[name]) {
      //   result.push(final.find(v => v.basic_info.title === nameAlias[name]))
      // }
      if (!fullMatch.length) {
        result = result.concat(music.filter(v => v.title.toLowerCase().includes(name.toLowerCase())));
      }
    }
    return uniq(result).filter(Boolean);
  }

  async downloadImage(url: string, dist: string) {
    try {
      const buffer = await this.ctx.http.get<ArrayBuffer>(url, {
        headers: { accept: 'image/*' },
        responseType: 'arraybuffer',
      });
      await writeFile(dist, Buffer.from(buffer));
    } catch (e) {
      this.logger.error('%s %s', url, e.stack);
    }
  }


  async drawBest50(b40: DataSource.MaimaiDX.UserBest50, dataFrom: string = "DIVING FISH") {
    let suggestions: Dict<string[]> = {};
    if (b40.standard.length) {
      suggestions['b35'] = this.suggestions(b40.standard[b40.standard.length - 1].dx_rating)
    }
    if (b40.dx.length) {
      suggestions['b15'] = this.suggestions(b40.dx[b40.dx.length - 1].dx_rating)
    }
    let page = await this.ctx.puppeteer.page();
    try {
      // 视口要在导航前定好：b50 页面是 5 列 × 310px 的固定宽度布局(约 1830px)，
      // 导航后再改视口会多一次重排。截图用 fullPage，尺寸由内容决定。
      await page.setViewport({ width: 1280, height: 768, deviceScaleFactor: 1 });
      await page.goto(`${this.assetBase}maimaidx/assets/b50.html`);
      // 页面里的 Vue 是从 CDN 加载的 module script，必须等 window.app 就绪再注入数据，
      // 否则 window.app 为 undefined 会直接抛 TypeError
      await page.waitForFunction(() => !!(window as any).app, { timeout: 30000 });
      await page.evaluate((data, assetBase, dataFrom, suggestions) => {
        // @ts-ignore
        window.app.resp = data;
        // @ts-ignore
        window.app.assetBase = assetBase;
        // @ts-ignore
        window.app.dataFrom = dataFrom;
        // @ts-ignore
        window.app.suggestions = suggestions;
      }, b40, this.assetBase, dataFrom, suggestions);

      // 等 Vue 渲染出卡片、字体加载完、以及所有封面图落地。
      // 封面是由本插件的服务端按需下载后转发的，首次出图可能很慢；
      // 原来的 waitForNetworkIdle({ idleTime: 10 }) 只要 30s 默认超时就会让整个出图失败，
      // 而空闲判定(10ms)也可能在图片还没开始请求时就返回，导致截图里封面大片空白。
      try {
        await page.evaluate(() => document.fonts.ready);
        await page.waitForFunction(() => {
          const cards = document.querySelectorAll('.card');
          if (!cards.length) return false;
          const imgs = Array.from(document.querySelectorAll('.card img')) as HTMLImageElement[];
          if (imgs.length < cards.length) return false;
          return imgs.every((img) => img.complete);
        }, { timeout: 60000, polling: 200 });
      } catch (e) {
        this.logger.warn('b50 资源未在超时内全部就绪，仍然继续截图: %s', e.message);
      }

      let r = await page.screenshot({
        fullPage: true,
        type: "jpeg",
        quality: 90
      });
      return r;
    } finally {
      // 出图失败时也要回收页面，否则会不断泄漏 puppeteer 的 page
      await page.close().catch(() => {});
    }
  }

  async ensureCover(_id: string | number) {
    let id = +_id > 10000 ? +_id - 10000 : +_id;
    let path1 = resolve(this.ctx.baseDir, `data/maimai/covers-t2d/UI_Jacket_${id.toString().padStart(6, '0')}.png`);
    if (existsSync(path1)) {
      this.logger.debug('use preloaded resource, %s', id);
      return `covers-t2d/UI_Jacket_${id.toString().padStart(6, '0')}.png`;
    }

    const { filename, uri } = this.preferred.cover(+_id);
    let path2 = resolve(this.ctx.baseDir, `data/maimai/covers-id/${filename}`);
    if (existsSync(path2)) return `covers-id/${filename}`;

    for (const remote of uri) {
      try {
        const buffer = await this.ctx.http.get<ArrayBuffer>(remote, {
          headers: { accept: 'image/*' },
          responseType: 'arraybuffer',
        });
        await writeFile(path2, Buffer.from(buffer));
        return `covers-id/${filename}`;
      } catch (e) {
        this.logger.error(`download image failed, %s`, remote);
        this.logger.error(e);
      }
    }

    throw new Error("use default");
    // if (songItem.id === "-1" || dfError) {
    //   const imageName = songItem._zetaraku.imageName
    //   const ztPath = resolve(this.ctx.baseDir, `data/maimai/covers-zt/${imageName}`)
    //   if (!existsSync(ztPath)) {
    //     await this.downloadImage(`https://dp4p6x0xfi5o9.cloudfront.net/maimai/img/cover/${imageName}`, ztPath)
    //   }
    // }
  }

  async start() {
    // await mkdir(resolve(this.ctx.baseDir, 'data/maimai/covers-zt'), { recursive: true })
    await mkdir(resolve(this.ctx.baseDir, 'data/maimai/covers-id'), { recursive: true });

    this.ctx.server.get(`/${this.assetPrefix}/maimaidx/data/(.*)`, async (koaCtx) => {
      const filename = koaCtx.request.url.slice(`/${this.assetPrefix}/maimaidx/data`.length);
      return koaSend(koaCtx, filename, {
        root: resolve(this.ctx.baseDir, './data/maimai/'),
        // immutable: true
      });
    });
    this.ctx.server.get(`/${this.assetPrefix}/maimaidx/covers/:id.png`, async (koaCtx) => {
      const { id } = koaCtx.params;
      try {
        let localFilename = await this.ensureCover(id);
        return koaSend(koaCtx, localFilename, {
          root: resolve(this.ctx.baseDir, './data/maimai/'),
          // immutable: true
        });
      } catch (e) {
        return koaSend(koaCtx, 'UI_Jacket_000000.png', {
          root: resolve(__dirname, '../assets'),
          // immutable: true
        });
      }
    });
    this.ctx.server.get(`/${this.assetPrefix}/maimaidx/assets/(.*)`, async (koaCtx) => {
      const filename = koaCtx.request.url.slice(`/${this.assetPrefix}/maimaidx/assets`.length);
      
      // 检查是否请求的是 b50.html
      if (this.assetPrefix === 'dev') {
          if (filename === '/b50.html') {
          // 准备测试数据
          const mockUserData = {
            name: "测试用户",
            rating: 15865,
            friend_code: 1234567890,
            standard_total: 7850.5,
            dx_total: 8015.0,
            standard: [
              {
                id: 1001,
                song_name: "FOUR DIMENSIONS",
                level: "13",
                level_index: 3,
                achievements: 100.5,
                fc: "FC+",
                fs: "FS+",
                dx_score: 2850,
                dx_rating: 22.4,
                rate: "SSS+",
                type: "standard"
              },
              {
                id: 1002,
                song_name: "INTERNET OVERDOSE",
                level: "14",
                level_index: 4,
                achievements: 100.8,
                fc: "AP",
                fs: "FSDX",
                dx_score: 3200,
                dx_rating: 24.1,
                rate: "SSS+",
                type: "dx"
              }
            ],
            dx: [
              {
                id: 1003,
                song_name: "INTERNET YAMERO",
                level: "14+",
                level_index: 4,
                achievements: 101.0,
                fc: "AP",
                fs: "FSDX",
                dx_score: 3500,
                dx_rating: 26.2,
                rate: "SSS+",
                type: "dx"
              },
              {
                id: 1003,
                song_name: "INTERNET YAMERO",
                level: "14+",
                level_index: 4,
                achievements: 101.0,
                fc: "AP",
                fs: "FSDX",
                dx_score: 3500,
                dx_rating: 26.2,
                rate: "SSS+",
                type: "dx"
              },{
                id: 1003,
                song_name: "INTERNET YAMERO",
                level: "14+",
                level_index: 4,
                achievements: 101.0,
                fc: "AP",
                fs: "FSDX",
                dx_score: 3500,
                dx_rating: 26.2,
                rate: "SSS+",
                type: "dx"
              },{
                id: 1003,
                song_name: "INTERNET YAMERO",
                level: "14+",
                level_index: 4,
                achievements: 101.0,
                fc: "AP",
                fs: "FSDX",
                dx_score: 3500,
                dx_rating: 26.2,
                rate: "SSS+",
                type: "dx"
              },{
                id: 1003,
                song_name: "INTERNET YAMERO",
                level: "14+",
                level_index: 4,
                achievements: 101.0,
                fc: "AP",
                fs: "FSDX",
                dx_score: 3500,
                dx_rating: 26.2,
                rate: "SSS+",
                type: "dx"
              },{
                id: 1003,
                song_name: "INTERNET YAMERO",
                level: "14+",
                level_index: 4,
                achievements: 101.0,
                fc: "AP",
                fs: "FSDX",
                dx_score: 3500,
                dx_rating: 26.2,
                rate: "SSS+",
                type: "dx"
              },
              {
                id: 1004,
                song_name: "CITRUS MONSTER",
                level: "14",
                level_index: 4,
                achievements: 100.9,
                fc: "AP",
                fs: "FSDX",
                dx_score: 3300,
                dx_rating: 25.0,
                rate: "SSS+",
                type: "dx"
              }
            ]
          };

          const mockSuggestions = {
            b35: ["SSS+ 14.0", "SSS 13.7", "SS+ 13.0"],
            b15: ["SSS+ 14.2", "SSS 13.9", "SS+ 13.2"]
          };

          // 读取 b50.html 文件内容
          const htmlPath = resolve(__dirname, '../assets/b50.html');
          let htmlContent = readFileSync(htmlPath, 'utf-8');

          // 将测试数据转换为 JavaScript 对象字面量，用于在客户端脚本中使用
          const jsData = `
            <script>
              window.mockResp = ${JSON.stringify(mockUserData)};
              window.mockAssetBase = "${this.assetBase}";
              window.mockDataFrom = "TEST DATA";
              window.mockSuggestions = ${JSON.stringify(mockSuggestions)};
              
              // 等待 Vue 应用加载完成后更新数据
              document.addEventListener('DOMContentLoaded', function() {
                if (window.app) {
                  window.app.resp = window.mockResp;
                  window.app.assetBase = window.mockAssetBase;
                  window.app.dataFrom = window.mockDataFrom;
                  window.app.suggestions = window.mockSuggestions;
                }
              });
            </script>
          `;

          // 将脚本注入到 </body> 标签前
          htmlContent = htmlContent.replace('</body>', jsData + '</body>');

          // 设置响应头
          koaCtx.set('Content-Type', 'text/html');
          koaCtx.body = htmlContent;
        } else {
            return koaSend(koaCtx, filename, {
                root: resolve(__dirname, '../assets'),
                // immutable: true
              });
          }
      } else {
        return koaSend(koaCtx, filename, {
            root: resolve(__dirname, '../assets'),
            // immutable: true
          });
      }
    });
    await this.updateData();
  }

  suggestions(bottom: number) {
    let result = [];
    let flag1 = false, flag2 = false, flag3 = false;
    for (let i = 0; i <= 15; i += 0.1) {
      if ((Math.floor(calcRating(i, 100.5) / 10) - bottom) >= 1 && !flag1) {
        result.push(`SSS+ ${i.toFixed(1)}`);
        flag1 = true;
      }
      if ((Math.floor(calcRating(i, 100) / 10) - bottom) >= 1 && !flag2) {
        result.push(`SSS ${i.toFixed(1)}`);
        flag2 = true;
      }
      if ((Math.floor(calcRating(i, 99.5) / 10) - bottom) >= 1 && !flag3) {
        result.push(`SS+ ${i.toFixed(1)}`);
        flag3 = true;
      }
    }
    return result;
  }
}
