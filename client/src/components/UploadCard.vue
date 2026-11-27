<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId } from 'vue'
import { ArrowUpRight, ImagePlus, LoaderCircle, Replace } from 'lucide-vue-next'
import { assetSchema } from '../../../shared/contracts.ts'
import { requestApi, assetUrl } from '../api.ts'
import { notice } from '../notifications.ts'
import { assetDragType, useWorkspace } from '../workspace.ts'
const props = defineProps<{ kind: 'model' | 'product'; assetId: string | null; title: string; caption: string }>()
const emit = defineEmits<{ 'update:assetId': [id: string | null] }>()
const workspace = useWorkspace()
const inputId = useId(), busy = ref(false), dragging = ref(false), hovered = ref(false)
const kindNames: Record<string, string> = { model: '模特图片', product: '商品图片', result: '生成作品' }
const imageTypes = ['image/jpeg', 'image/png', 'image/webp']
const asset = computed(() => workspace.assets.find(item => item.id === props.assetId))
const available = computed(() => workspace.assets.filter(item => item.kind === props.kind))
const selected = computed({ get: () => props.assetId ?? '', set: value => emit('update:assetId', value || null) })

async function upload(file: File) {
  if (file.type && !imageTypes.includes(file.type)) throw new Error('仅支持 JPG、PNG 或 WebP 图片')
  if (file.size > 5 * 1024 * 1024) throw new Error('参考图片不能超过 5 MB')
  busy.value = true
  // 粘贴的图片没有可读的文件名，按粘贴时间命名。
  const source = file.name === 'image.png' ? new File([file], `粘贴图片-${Date.now()}.png`, { type: file.type }) : file
  const form = new FormData(); form.set('file', source); form.set('kind', props.kind)
  const uploaded = await requestApi('/assets', assetSchema, { method: 'POST', body: form }).finally(() => { busy.value = false })
  workspace.assets = [uploaded, ...workspace.assets]
  emit('update:assetId', uploaded.id)
}

async function changed(event: Event) {
  if (!(event.target instanceof HTMLInputElement)) throw new Error('图片选择器不可用')
  const file = event.target.files?.item(0)
  if (file) await upload(file)
  event.target.value = ''
}

/** 优先选用素材库里已有的图片，其次是拖入的图片文件。 */
async function dropped(event: DragEvent) {
  dragging.value = false
  if (busy.value) return
  const transfer = event.dataTransfer
  if (!transfer) return
  const assetId = transfer.getData(assetDragType)
  if (assetId) {
    const item = workspace.assets.find(asset => asset.id === assetId)
    if (!item) throw new Error('图片不存在或不属于当前商家')
    if (item.kind !== props.kind) throw new Error(`${props.title}不能使用${kindNames[item.kind]}`)
    emit('update:assetId', item.id)
    return
  }
  const file = transfer.files.item(0)
  if (file) await upload(file)
}

/** 粘贴剪贴板中的图片，例如截图或在文件夹里复制的图片文件。 */
async function pasted(event: ClipboardEvent) {
  if (busy.value) return
  const file = Array.from(event.clipboardData?.items ?? []).find(item => item.kind === 'file')?.getAsFile()
  if (!file) return
  event.preventDefault()
  await upload(file)
}

/** 鼠标停在卡片上时无需点击即可粘贴；正在输入文字时不接管。 */
function pastedNearby(event: ClipboardEvent) {
  const target = event.target
  if (!hovered.value) return
  if (target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return
  void pasted(event).catch((error: unknown) => { notice.value = { text: error instanceof Error ? error.message : '图片上传失败', type: 'error' } })
}
onMounted(() => window.addEventListener('paste', pastedNearby))
onBeforeUnmount(() => window.removeEventListener('paste', pastedNearby))
</script>

<template>
  <div :class="['upload-card', { dragging, filled: asset }]" tabindex="0" @mouseenter="hovered = true" @mouseleave="hovered = false" @dragover.prevent="dragging = true" @dragleave.prevent="dragging = false" @drop.prevent="dropped" @paste="pasted">
    <div class="upload-caption"><span>{{ title }}</span><ArrowUpRight :size="15" /></div>
    <label :for="inputId" class="upload-surface" :class="{ 'is-busy': busy }">
      <img v-if="asset" :src="assetUrl(asset.id)" :alt="asset.name" />
      <div v-else class="upload-empty"><ImagePlus :size="30" :stroke-width="1.2" /><strong>{{ caption }}</strong><span>点击上传、拖入或粘贴图片</span><small>JPG / PNG / WebP · 5 MB 以内</small></div>
      <div v-if="busy" class="upload-loading"><LoaderCircle class="spin" :size="25" /><span>正在上传图片</span></div>
      <span v-if="asset" class="replace-tag"><Replace :size="13" /> 更换图片</span>
    </label>
    <input :id="inputId" class="visually-hidden" type="file" accept="image/jpeg,image/png,image/webp" :disabled="busy" :aria-label="title" @change="changed" />
    <div v-if="asset" class="asset-caption"><span>{{ asset.name }}</span><small>{{ asset.width }} × {{ asset.height }}</small></div>
    <select v-if="available.length" v-model="selected" class="library-select" :aria-label="`从素材库选择${title}`"><option value="">从素材库选择</option><option v-for="item in available" :key="item.id" :value="item.id">{{ item.name }}</option></select>
  </div>
</template>
