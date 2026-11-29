import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { parse } from 'csv-parse/sync'
import { z, ZodError } from 'zod'
import sharp from 'sharp'
import { productInputSchema, productSchema, searchProductsSchema } from '../shared/contracts.ts'
import { saveAsset } from './assets.ts'
import { HttpError } from './errors.ts'

const columns = 'id,sku,name,category,color,material,priceCents,stock,description,imageAssetId,version,updatedAt'
const csvRow = productInputSchema.omit({ imageAssetId: true }).extend({
  sku: z.string({ error: '缺少商品编码列' }).trim().min(1, '商品编码不能为空'),
  name: z.string({ error: '缺少商品名称列' }).trim().min(1, '商品名称不能为空'),
  category: z.string({ error: '缺少品类列' }).trim().min(1, '品类不能为空'),
  priceCents: z.string({ error: '缺少售价列' }).trim().min(1, '售价不能为空')
    .pipe(z.coerce.number<string>({ error: '售价必须是有效数字' }).int('售价必须是整数').min(0, '售价不能是负数').max(100_000_000, '售价超出上限')),
  stock: z.string({ error: '缺少库存列' }).trim().min(1, '库存不能为空')
    .pipe(z.coerce.number<string>({ error: '库存必须是有效数字' }).int('库存必须是整数').min(0, '库存不能是负数').max(10_000_000, '库存超出上限')),
  // 可选资料列允许整列缺失，与模板中保留空字符串的效果一致。
  color: z.string({ error: '颜色列内容无效' }).trim().max(40, '颜色最长 40 个字符').default(''),
  material: z.string({ error: '材质列内容无效' }).trim().max(100, '材质最长 100 个字符').default(''),
  description: z.string({ error: '商品描述列内容无效' }).trim().max(1500, '商品描述最长 1500 个字符').default(''),
}).strict()

/** 校验错误按 CSV 行号组织，直接指出需要修正的位置。 */
function csvValidationMessage(error: ZodError) {
  return error.issues.map(issue => {
    const [row, ...field] = issue.path
    const position = /^\d+$/.test(String(row)) ? `第 ${Number(row) + 1} 行` : 'CSV'
    return `${position}${field.length ? ` ${field.join('.')}` : ''}：${issue.message}`
  }).join('；')
}

/** 关键词按字面量匹配，转义 LIKE 通配符，避免 % 和 _ 被当作模式。 */
const likeTerm = (value: string) => value.replace(/[\\%_]/g, char => `\\${char}`)

/** 获取本店单件商品，跨商家 ID 同样返回不存在。 */
export function getProduct(database: DatabaseSync, merchantId: string, productId: string) {
  const row = database.prepare(`SELECT ${columns} FROM products WHERE merchantId=? AND id=?`).get(merchantId, productId)
  if (!row) throw new HttpError(404, '商品不存在或不属于当前商家')
  return productSchema.parse(row)
}

/** 商品列表和 Agent 使用同一查询边界，参数不允许指定商家。 */
export function searchProducts(database: DatabaseSync, merchantId: string, value: unknown) {
  const input = searchProductsSchema.parse(value)
  const term = `%${likeTerm(input.query)}%`
  return database.prepare(`SELECT ${columns} FROM products WHERE merchantId=?
    AND (name LIKE ? ESCAPE '\\' OR sku LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')
    AND (?='' OR category=?) AND (?=0 OR stock>0) ORDER BY updatedAt DESC LIMIT ?`)
    .all(merchantId, term, term, term, term, input.category ?? '', input.category ?? '', Number(input.inStock), input.limit)
    .map(row => productSchema.parse(row))
}

/** 商家工作台读取完整商品资料，库存为零的商品仍保留记录。 */
export function listProducts(database: DatabaseSync, merchantId: string, query: string) {
  const term = `%${likeTerm(query)}%`
  return database.prepare(`SELECT ${columns} FROM products WHERE merchantId=? AND (name LIKE ? ESCAPE '\\' OR sku LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\') ORDER BY updatedAt DESC`)
    .all(merchantId, term, term, term).map(row => productSchema.parse(row))
}

/** 新增与编辑商品均校验素材归属，编辑使用显式版本防止覆盖他人修改。 */
export function saveProduct(database: DatabaseSync, merchantId: string, value: unknown, id?: string) {
  const input = productInputSchema.extend({ version: z.number().int().positive().optional() }).parse(value)
  if (input.imageAssetId && !database.prepare("SELECT id FROM assets WHERE merchantId=? AND id=? AND kind='product'").get(merchantId, input.imageAssetId)) {
    throw new HttpError(400, '请选择当前商家的商品图片')
  }
  const existingSku = database.prepare('SELECT id FROM products WHERE merchantId=? AND sku=?').get(merchantId, input.sku)
  if (existingSku && existingSku.id !== id) throw new HttpError(409, '该商品编码已经存在')
  const productId = id ?? randomUUID(), updatedAt = new Date().toISOString()
  if (id) {
    getProduct(database, merchantId, id)
    if (!input.version) throw new HttpError(400, '编辑商品缺少版本信息')
    const result = database.prepare(`UPDATE products SET sku=?,name=?,category=?,color=?,material=?,priceCents=?,stock=?,description=?,imageAssetId=?,version=version+1,updatedAt=? WHERE merchantId=? AND id=? AND version=?`)
      .run(input.sku, input.name, input.category, input.color, input.material, input.priceCents, input.stock, input.description, input.imageAssetId, updatedAt, merchantId, id, input.version)
    if (result.changes !== 1) throw new HttpError(409, '商品已被修改，请重新加载后编辑')
  } else {
    database.prepare('INSERT INTO products(id,merchantId,sku,name,category,color,material,priceCents,stock,description,imageAssetId,version,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?)')
      .run(productId, merchantId, input.sku, input.name, input.category, input.color, input.material, input.priceCents, input.stock, input.description, input.imageAssetId, updatedAt)
  }
  return getProduct(database, merchantId, productId)
}

/** 使用成熟 CSV 库解析格式，校验完整文件后在同一事务中导入商品资料。 */
export function importProducts(database: DatabaseSync, merchantId: string, content: Buffer) {
  if (!isUtf8(content)) throw new HttpError(400, 'CSV 必须使用 UTF-8 编码，请从表格软件另存为 CSV UTF-8')
  let rows: Array<{ sku: string; name: string; category: string; color: string; material: string; priceCents: number; stock: number; description: string }>
  try {
    rows = z.array(csvRow).min(1, 'CSV 中没有商品记录').max(2000, '一次最多导入 2000 条商品')
      .parse(parse(content, { columns: true, bom: true, skip_empty_lines: true, trim: true }))
  } catch (error) {
    if (error instanceof ZodError) throw new HttpError(400, `CSV 校验失败：${csvValidationMessage(error)}`)
    throw error
  }
  if (new Set(rows.map(row => row.sku)).size !== rows.length) throw new HttpError(400, 'CSV 内存在重复商品编码，请修正后导入')
  const now = new Date().toISOString()
  const statement = database.prepare(`INSERT INTO products(id,merchantId,sku,name,category,color,material,priceCents,stock,description,imageAssetId,version,updatedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,NULL,1,?) ON CONFLICT(merchantId,sku) DO UPDATE SET name=excluded.name,category=excluded.category,color=excluded.color,
    material=excluded.material,priceCents=excluded.priceCents,stock=excluded.stock,description=excluded.description,version=products.version+1,updatedAt=excluded.updatedAt`)
  database.exec('BEGIN IMMEDIATE')
  try {
    for (const row of rows) statement.run(randomUUID(), merchantId, row.sku, row.name, row.category, row.color, row.material, row.priceCents, row.stock, row.description, now)
    database.exec('COMMIT')
  } finally {
    if (database.isTransaction) database.exec('ROLLBACK')
  }
  return { imported: rows.length }
}

/** 批量按文件名关联商品图片：文件名去掉扩展名后必须匹配本店商品编码。 */
export async function attachProductImages(database: DatabaseSync, merchantId: string, directory: string,
  files: Array<{ originalname: string; buffer: Buffer }>) {
  if (!files.length) throw new HttpError(400, '请选择以商品编码命名的图片文件')
  const resolved = files.map(file => ({ file, sku: file.originalname.replace(/\.[^.]+$/, '').trim() }))
  const missing: string[] = []
  const matched = new Map<string, { originalname: string; buffer: Buffer }>()
  for (const { file, sku } of resolved) {
    if (!sku) throw new HttpError(400, `文件名 ${file.originalname} 无法解析商品编码，请以“编码.扩展名”命名，例如 SK-100.png`)
    if (matched.has(sku)) throw new HttpError(400, `商品编码 ${sku} 对应了多个文件：${matched.get(sku)!.originalname} 与 ${file.originalname}`)
    const exists = database.prepare('SELECT id FROM products WHERE merchantId=? AND sku=?').get(merchantId, sku)
    if (!exists) missing.push(file.originalname)
    else matched.set(sku, file)
  }
  if (missing.length) throw new HttpError(400, `以下文件未匹配到本店商品编码：${missing.join('、')}`)
  // 先完整校验全部图片内容，再保存素材，最后在同一事务中更新商品主图。
  for (const { originalname, buffer } of matched.values()) {
    let metadata
    try {
      metadata = await sharp(buffer, { limitInputPixels: 24_000_000 }).metadata()
    } catch {
      throw new HttpError(400, `图片 ${originalname} 无法读取，请检查文件是否损坏`)
    }
    const format = z.enum(['jpeg', 'png', 'webp']).safeParse(metadata.format)
    if (!format.success) throw new HttpError(400, `图片 ${originalname} 格式不支持，请使用 JPG、PNG 或 WebP`)
    if (!metadata.width || !metadata.height || metadata.width < 128 || metadata.height < 128) throw new HttpError(400, `图片 ${originalname} 宽高需要至少 128 像素`)
  }
  const attached: Array<{ sku: string; assetId: string }> = []
  for (const [sku, file] of matched) {
    const asset = await saveAsset(database, directory, merchantId, 'product', file.originalname, file.buffer)
    attached.push({ sku, assetId: asset.id })
  }
  const now = new Date().toISOString()
  database.exec('BEGIN IMMEDIATE')
  try {
    for (const item of attached) {
      const result = database.prepare('UPDATE products SET imageAssetId=?, version=version+1, updatedAt=? WHERE merchantId=? AND sku=?')
        .run(item.assetId, now, merchantId, item.sku)
      if (result.changes !== 1) throw new HttpError(409, `商品 ${item.sku} 已被修改或不存在，请刷新后重试`)
    }
    database.exec('COMMIT')
  } finally {
    if (database.isTransaction) database.exec('ROLLBACK')
  }
  return { matched: attached.length }
}
