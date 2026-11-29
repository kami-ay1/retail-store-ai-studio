<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { ArrowDownToLine, ArrowRight, Check, FileText, LoaderCircle, ScanLine, Sparkles, Tag } from 'lucide-vue-next'
import { z } from 'zod'
import { assetSchema, decorateInputSchema, generationRatioLabels, generationRatioSchema, generationSchema, type GenerationRatio } from '../../../shared/contracts.ts'
import { useWorkspace } from '../workspace.ts'
import { ApiError, assetUrl, requestApi } from '../api.ts'
import { notifySuccess } from '../notifications.ts'
import UploadCard from './UploadCard.vue'
import AgentPanel from './AgentPanel.vue'
import ModalShell from './ModalShell.vue'
const workspace = useWorkspace(), busy = ref(false), showPrompt = ref(false)
const decorateOpen = ref(false), decorateBusy = ref(false), decorateResult = ref<z.output<typeof assetSchema> | null>(null)
const decorateForm = reactive({ labelText: '', watermarkText: '', size: 'original' as 'original' | 'square' | 'portrait' })
const product = computed(() => workspace.products.find(item => item.id === workspace.draft.productId))
const task = computed(() => workspace.generations.find(item => item.id === workspace.activeGenerationId) ?? workspace.generations[0])
const canGenerate = computed(() => workspace.integration.imageReady && product.value && product.value.stock > 0 && workspace.draft.modelAssetId && workspace.draft.productAssetId && workspace.draft.scene.trim() && workspace.draft.style.trim() && !busy.value)
const statusLabels = { queued: '正在排队', running: '正在生成', succeeded: '生成完成', failed: '生成失败', interrupted: '状态待确认' }
const ratioOptions = (Object.keys(generationRatioLabels) as GenerationRatio[]).map(value => ({ value, label: generationRatioLabels[value] }))
const resultAssetIds = computed(() => task.value?.resultAssetIds ?? [])
const activeResultIndex = ref(0)
const activeAssetId = computed(() => resultAssetIds.value[Math.min(activeResultIndex.value, Math.max(resultAssetIds.value.length - 1, 0))])
watch(() => task.value?.id, () => { activeResultIndex.value = 0 })
let requestKey = crypto.randomUUID()

function chooseProduct(event: Event) {
  if (!(event.target instanceof HTMLSelectElement)) throw new Error('商品选择器不可用')
  workspace.selectProduct(event.target.value)
}

async function generate() {
  if (!product.value || !canGenerate.value) return
  busy.value = true
  try {
    const result = await requestApi('/generations', generationSchema, { method: 'POST', body: JSON.stringify({
      requestKey, productId: product.value.id, productVersion: product.value.version, modelAssetId: workspace.draft.modelAssetId,
      productAssetId: workspace.draft.productAssetId, scene: workspace.draft.scene, style: workspace.draft.style, instructions: workspace.draft.instructions,
      ratio: workspace.draft.ratio, candidates: workspace.draft.candidates, ...(workspace.adoptedPlanId ? { planId: workspace.adoptedPlanId } : {}),
    }) })
    workspace.activeGenerationId = result.id
    const existing = workspace.generations.find(item => item.id === result.id)
    if (!existing || existing.updatedAt <= result.updatedAt) workspace.generations = [result, ...workspace.generations.filter(item => item.id !== result.id)]
  } catch (error) {
    // 服务端明确拒绝时没有创建任务，轮换幂等标识，
    // 避免修正参数后重试仍命中旧键返回“已用于另一组参数”。
    if (error instanceof ApiError) requestKey = crypto.randomUUID()
    throw error
  } finally {
    busy.value = false
  }
}

/** 打开营销标注弹窗：价格标签默认使用商品售价，水印默认门店名称。 */
function openDecorate() {
  if (!task.value?.resultAssetIds.length) return
  decorateForm.labelText = `¥${(task.value.product.priceCents / 100).toFixed(2).replace(/\.00$/, '')}`
  decorateForm.watermarkText = workspace.session?.merchantName ?? ''
  decorateForm.size = 'original'
  decorateResult.value = null
  decorateOpen.value = true
}

async function submitDecorate() {
  if (!activeAssetId.value) return
  decorateBusy.value = true
  const result = await requestApi('/assets/decorate', assetSchema, { method: 'POST', body: JSON.stringify({
    ...decorateInputSchema.parse({ sourceAssetId: activeAssetId.value, labelText: decorateForm.labelText, watermarkText: decorateForm.watermarkText, size: decorateForm.size }),
  }) }).finally(() => { decorateBusy.value = false })
  workspace.assets = [result, ...workspace.assets]
  decorateResult.value = result
  notifySuccess('营销图已保存到创作素材')
}
</script>

<template>
  <section class="studio-hero"><div><div class="eyebrow">MADE FOR RETAIL STORES</div><h1>让门店好货，更好地被看见<span>。</span></h1><p>围绕在售商品与实际库存，为门店上新、导购推荐和社群营销准备搭配图片。</p></div><span class="edition-label">DIANDA<br />STORE / 01</span></section>
  <div class="studio-layout">
    <section class="creation-panel">
      <div class="section-label"><span><i class="step-index">01</i>选择创作素材</span><span class="micro-label">SOURCE MATERIALS</span></div>
      <div class="upload-grid"><UploadCard v-model:asset-id="workspace.draft.modelAssetId" kind="model" title="模特图片" caption="选择画面中的人物" /><UploadCard v-model:asset-id="workspace.draft.productAssetId" kind="product" title="商品图片" caption="选择需要展示的商品" /></div>
      <label class="field-label" for="studio-product">关联本店商品</label>
      <select id="studio-product" :value="workspace.draft.productId" @change="chooseProduct"><option value="">选择商品，读取真实商品资料</option><option v-for="item in workspace.products" :key="item.id" :value="item.id" :disabled="item.stock < 1">{{ item.name }} · {{ item.sku }}{{ item.stock < 1 ? ' · 暂无库存' : '' }}</option></select>
      <div v-if="product" class="product-context"><Check :size="14" /><span>{{ product.category }}<template v-if="product.color"> · {{ product.color }}</template><template v-if="product.material"> · {{ product.material }}</template></span><small>库存 {{ product.stock }}</small></div>
      <div v-else-if="!workspace.products.length" class="inline-notice">还没有商品资料。<button class="text-button" @click="workspace.view = 'catalog'">导入 CSV 商品文件<ArrowRight :size="12" /></button></div>
      <div class="section-label second-step"><span><i class="step-index">02</i>定义画面风格</span><span class="micro-label">CREATIVE DIRECTION</span></div>
      <div class="field-pair"><label class="field-label">拍摄场景<input v-model="workspace.draft.scene" maxlength="500" placeholder="例如：自然光下的城市街景" /></label><label class="field-label">视觉风格<input v-model="workspace.draft.style" maxlength="200" placeholder="例如：自然、清爽的电商摄影" /></label></div>
      <label class="field-label">补充创作要求<textarea v-model="workspace.draft.instructions" maxlength="2000" rows="2" placeholder="例如：保留衣服的刺绣细节，背景干净，突出面料质感" /></label>
      <div class="generation-toolbar"><div class="ratio-picker" role="radiogroup" aria-label="生成画幅"><button v-for="option in ratioOptions" :key="option.value" type="button" :class="{ active: workspace.draft.ratio === option.value }" :aria-pressed="workspace.draft.ratio === option.value" @click="workspace.draft.ratio = option.value"><ScanLine v-if="option.value === workspace.draft.ratio" :size="13" />{{ option.label }}</button></div><div class="candidates-picker" role="radiogroup" aria-label="候选数量"><span class="candidates-label">候选</span><button v-for="count in 4" :key="count" type="button" :class="{ active: workspace.draft.candidates === count }" :aria-pressed="workspace.draft.candidates === count" @click="workspace.draft.candidates = count">{{ count }} 张</button></div><span v-if="workspace.adoptedPlanId" class="plan-applied"><Check :size="13" />已采用 Agent 方案</span><button class="button button-dark" :disabled="!canGenerate" @click="generate"><LoaderCircle v-if="busy" class="spin" :size="17" /><Sparkles v-else :size="17" />生成搭配图<ArrowRight :size="16" /></button></div>
      <div v-if="!workspace.integration.imageReady" class="inline-notice">{{ workspace.integration.workflowPublished ? '生图服务尚未连接。' : '生图工作流保留为草稿，API 调用暂未启用。' }}<button class="text-button" @click="workspace.view = 'settings'">查看接入设置</button></div>
    </section>
    <section class="preview-panel">
      <div class="preview-heading"><span>创作预览</span><span class="micro-label">YOUR NEXT VISUAL</span></div>
      <div class="preview-canvas" :class="{ 'has-image': task?.status === 'succeeded' }">
        <img v-if="task?.status === 'succeeded' && activeAssetId" :src="assetUrl(activeAssetId)" :alt="`${task.product.name}的搭配图`" />
        <div v-else-if="task" class="canvas-state"><LoaderCircle v-if="task.status === 'queued' || task.status === 'running'" class="spin" :size="32" :stroke-width="1" /><ScanLine v-else :size="32" :stroke-width="1" /><span class="eyebrow">{{ statusLabels[task.status] }}</span><p>{{ task.error || '生成完成后，图片会保存在创作记录中。' }}</p></div>
        <div v-else class="canvas-state"><div class="canvas-mark">D</div><span class="eyebrow">IMAGINE THE POSSIBILITIES</span><p>两张图片，一种新的表达。<br />你的第一张搭配图，从这里开始。</p></div>
        <span class="canvas-corner top-left"></span><span class="canvas-corner bottom-right"></span>
      </div>
      <div v-if="resultAssetIds.length > 1" class="result-thumbs" role="tablist" aria-label="候选结果切换">
        <button v-for="(assetId, index) in resultAssetIds" :key="assetId" role="tab" :aria-selected="index === activeResultIndex" :aria-label="`查看第 ${index + 1} 张候选`" :class="{ active: index === activeResultIndex }" @click="activeResultIndex = index"><img :src="assetUrl(assetId)" alt="" /></button>
      </div>
      <div class="preview-footer"><div><span>{{ task ? task.product.name : '留白，等待灵感' }}</span><small>{{ task ? new Date(task.createdAt).toLocaleString('zh-CN') : '真实生成结果将在这里展示' }}<template v-if="resultAssetIds.length > 1"> · 共 {{ resultAssetIds.length }} 张候选</template></small></div><div v-if="task" class="preview-actions"><button class="icon-button" aria-label="查看生成资料与提示词" @click="showPrompt = true"><FileText :size="17" /></button><button v-if="task.status === 'succeeded' && activeAssetId" class="icon-button" aria-label="制作营销图" @click="openDecorate"><Tag :size="17" /></button><a v-if="activeAssetId" class="icon-button" aria-label="下载生成图片" :href="`${assetUrl(activeAssetId)}?download=1`" download><ArrowDownToLine :size="17" /></a></div></div>
    </section>
  </div>
  <AgentPanel />
  <ModalShell :open="showPrompt" title="本次生成使用的商品资料与提示词" wide @close="showPrompt = false"><template v-if="task"><p class="muted">商品编码 {{ task.product.sku }} · 资料版本 {{ task.product.version }}</p><pre class="prompt-content">{{ task.prompt }}</pre></template></ModalShell>
  <ModalShell :open="decorateOpen" title="制作营销图" @close="decorateOpen = false">
    <template v-if="decorateResult">
      <p class="muted">营销图已保存到创作素材，可直接下载使用。</p>
      <img class="decorate-preview" :src="assetUrl(decorateResult.id)" :alt="decorateResult.name" />
      <div class="modal-footer"><a class="button button-plain" :href="`${assetUrl(decorateResult.id)}?download=1`" download><ArrowDownToLine :size="15" />下载营销图</a><button class="button button-dark" type="button" @click="decorateOpen = false">完成</button></div>
    </template>
    <template v-else>
      <p class="muted">在生成结果上添加价格标签、门店水印，或导出为社群常用尺寸。</p>
      <div class="decorate-form">
        <label class="field-label">价格标签<input v-model="decorateForm.labelText" maxlength="30" placeholder="例如 ¥199，留空则不添加" /></label>
        <label class="field-label">门店水印<input v-model="decorateForm.watermarkText" maxlength="30" placeholder="例如门店名称，留空则不添加" /></label>
        <label class="field-label">导出尺寸<select v-model="decorateForm.size"><option value="original">保持原图比例</option><option value="square">方形 1:1 · 朋友圈</option><option value="portrait">竖屏 9:16 · 视频封面</option></select></label>
      </div>
      <div class="modal-footer"><button class="button button-plain" type="button" @click="decorateOpen = false">取消</button><button class="button button-dark" :disabled="decorateBusy" @click="submitDecorate"><LoaderCircle v-if="decorateBusy" class="spin" :size="15" />{{ decorateBusy ? '正在制作' : '生成营销图' }}</button></div>
    </template>
  </ModalShell>
</template>

<style scoped>
.generation-toolbar { flex-wrap: wrap; }
.ratio-picker, .candidates-picker { display: inline-flex; align-items: center; gap: 3px; background: #f0f3e9; border-radius: 5px; padding: 3px; }
.ratio-picker button, .candidates-picker button { display: inline-flex; align-items: center; gap: 4px; border: 0; background: transparent; color: #929d83; padding: 6px 9px; border-radius: 4px; font-size: 10px; cursor: pointer; }
.ratio-picker button.active, .candidates-picker button.active { background: #fffefb; color: #536b40; box-shadow: 0 1px 3px #273a1510; }
.candidates-label { color: #929d83; font-size: 10px; padding: 0 4px 0 8px; }
.result-thumbs { display: flex; gap: 8px; margin-top: 12px; }
.result-thumbs button { width: 56px; height: 56px; padding: 0; border: 2px solid transparent; border-radius: 8px; overflow: hidden; cursor: pointer; background: #f0f3e9; }
.result-thumbs button.active { border-color: #536b40; }
.result-thumbs img { width: 100%; height: 100%; object-fit: cover; display: block; }
.decorate-form { display: flex; flex-direction: column; gap: 4px; margin-top: 10px; }
.decorate-preview { display: block; max-width: 100%; max-height: 420px; margin: 12px auto 0; border-radius: 6px; border: 1px solid #e2ddcb; }
</style>
