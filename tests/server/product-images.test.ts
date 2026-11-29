import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import sharp from 'sharp'
import { openDatabase } from '../../server/database.ts'
import { createApp } from '../../server/app.ts'

async function makeImage(format: 'png' | 'jpeg') {
  return sharp({ create: { width: 300, height: 400, channels: 3, background: '#536b40' } }).toFormat(format).toBuffer()
}

test('商品图片按文件名编码批量关联，商品版本随之更新', async context => {
  const root = resolve('work/tests/product-images'); mkdirSync(root, { recursive: true })
  const directory = mkdtempSync(resolve(root, 'run-')), database = openDatabase(resolve(directory, 'test.sqlite'))
  const server = createApp(database, directory).listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  context.after(() => { server.closeAllConnections(); server.close(); database.close() })
  const registered = await fetch(`${base}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ merchantName: '批量图片验收', email: 'batch@example.com', password: 'Acceptance-2026!' }) })
  const cookie = registered.headers.get('set-cookie')!.split(';')[0]
  const createProduct = async (sku: string) => {
    const result = await fetch(`${base}/api/products`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ sku, name: `商品 ${sku}`, category: '上衣', color: '', material: '', priceCents: 9900, stock: 4, description: '', imageAssetId: null }) })
    assert.equal(result.status, 201)
  }
  await createProduct('IMG-1'), await createProduct('IMG-2')
  const form = new FormData()
  form.append('files', new Blob([await makeImage('png')], { type: 'image/png' }), 'IMG-1.png')
  form.append('files', new Blob([await makeImage('jpeg')], { type: 'image/jpeg' }), 'IMG-2.jpg')
  const attach = await fetch(`${base}/api/products/images`, { method: 'POST', headers: { Cookie: cookie, Origin: 'http://127.0.0.1:5173' }, body: form })
  assert.equal(attach.status, 201)
  assert.deepEqual(await attach.json(), { matched: 2 })
  const list = await (await fetch(`${base}/api/products`, { headers: { Cookie: cookie } })).json()
  assert.equal(list.length, 2)
  for (const product of list as Array<{ sku: string; version: number; imageAssetId: string | null }>) {
    assert.ok(product.imageAssetId, `${product.sku} 应该有关联主图`)
    assert.equal(product.version, 2, '关联主图会产生新的商品版本')
  }
})

test('存在未匹配编码或重复文件时整批拒绝，商品资料不变', async context => {
  const root = resolve('work/tests/product-images'); mkdirSync(root, { recursive: true })
  const directory = mkdtempSync(resolve(root, 'run-')), database = openDatabase(resolve(directory, 'test.sqlite'))
  const server = createApp(database, directory).listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  context.after(() => { server.closeAllConnections(); server.close(); database.close() })
  const registered = await fetch(`${base}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ merchantName: '整批拒绝验收', email: 'batch-reject@example.com', password: 'Acceptance-2026!' }) })
  const cookie = registered.headers.get('set-cookie')!.split(';')[0]
  const created = await fetch(`${base}/api/products`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ sku: 'KEEP-1', name: '保留商品', category: '上衣', color: '', material: '', priceCents: 9900, stock: 4, description: '', imageAssetId: null }) })
  assert.equal(created.status, 201)
  const post = (form: FormData) => fetch(`${base}/api/products/images`, { method: 'POST', headers: { Cookie: cookie, Origin: 'http://127.0.0.1:5173' }, body: form })
  // 未匹配的编码
  const unknownForm = new FormData()
  unknownForm.append('files', new Blob([await makeImage('png')], { type: 'image/png' }), 'KEEP-1.png')
  unknownForm.append('files', new Blob([await makeImage('png')], { type: 'image/png' }), 'NOPE-9.png')
  const unknown = await post(unknownForm)
  assert.equal(unknown.status, 400)
  assert.ok((await unknown.json()).message.includes('NOPE-9.png'))
  // 同一编码两个文件
  const duplicateForm = new FormData()
  duplicateForm.append('files', new Blob([await makeImage('png')], { type: 'image/png' }), 'KEEP-1.png')
  duplicateForm.append('files', new Blob([await makeImage('jpeg')], { type: 'image/jpeg' }), 'KEEP-1.jpg')
  const duplicate = await post(duplicateForm)
  assert.equal(duplicate.status, 400)
  // 非图片内容
  const invalidForm = new FormData()
  invalidForm.append('files', new Blob([Buffer.from('这不是图片')], { type: 'text/plain' }), 'KEEP-1.png')
  const invalid = await post(invalidForm)
  assert.equal(invalid.status, 400)
  // 整批拒绝后商品资料保持原样
  const list = await (await fetch(`${base}/api/products`, { headers: { Cookie: cookie } })).json()
  assert.equal((list as Array<{ version: number; imageAssetId: string | null }>)[0].version, 1)
  assert.equal((list as Array<{ imageAssetId: string | null }>)[0].imageAssetId, null)
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM assets').get()?.count, 0)
})

test('图片关联限定当前商家，跨商家同名编码互不影响', async context => {
  const root = resolve('work/tests/product-images'); mkdirSync(root, { recursive: true })
  const directory = mkdtempSync(resolve(root, 'run-')), database = openDatabase(resolve(directory, 'test.sqlite'))
  const server = createApp(database, directory).listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  context.after(() => { server.closeAllConnections(); server.close(); database.close() })
  const register = async (email: string) => {
    const result = await fetch(`${base}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ merchantName: '隔离验收', email, password: 'Acceptance-2026!' }) })
    return result.headers.get('set-cookie')!.split(';')[0]
  }
  const cookieA = await register('iso-a@example.com'), cookieB = await register('iso-b@example.com')
  for (const cookie of [cookieA, cookieB]) {
    const created = await fetch(`${base}/api/products`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ sku: 'SAME-1', name: '同名编码商品', category: '上衣', color: '', material: '', priceCents: 9900, stock: 4, description: '', imageAssetId: null }) })
    assert.equal(created.status, 201)
  }
  const form = new FormData()
  form.append('files', new Blob([await makeImage('png')], { type: 'image/png' }), 'SAME-1.png')
  const attach = await fetch(`${base}/api/products/images`, { method: 'POST', headers: { Cookie: cookieA, Origin: 'http://127.0.0.1:5173' }, body: form })
  assert.equal(attach.status, 201)
  assert.deepEqual(await attach.json(), { matched: 1 })
  const listA = await (await fetch(`${base}/api/products`, { headers: { Cookie: cookieA } })).json() as Array<{ imageAssetId: string | null }>
  const listB = await (await fetch(`${base}/api/products`, { headers: { Cookie: cookieB } })).json() as Array<{ imageAssetId: string | null }>
  assert.ok(listA[0].imageAssetId)
  assert.equal(listB[0].imageAssetId, null)
})
