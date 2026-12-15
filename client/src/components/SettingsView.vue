<script setup lang="ts">
import { Check, CircleHelp, RefreshCw, Unplug } from 'lucide-vue-next'
import { useWorkspace } from '../workspace.ts'
const workspace = useWorkspace()
</script>

<template>
  <header class="page-heading"><div><div class="eyebrow">CONNECTED TO CREATE</div><h1>服务连接</h1><p>连接搭配策划模型、生图模型与商品语义检索。</p></div><button class="button button-plain" @click="workspace.load()"><RefreshCw :size="15" />刷新连接状态</button></header>
  <div class="settings-grid">
    <section class="settings-card">
      <div class="settings-icon"><Check v-if="workspace.integration.imageReady" :size="22" /><Unplug v-else :size="22" /></div>
      <h2>商品搭配图生成</h2>
      <span class="status-badge" :class="workspace.integration.imageReady ? 'succeeded' : 'interrupted'">{{ workspace.integration.imageReady ? '已配置' : '尚未配置' }}</span>
      <p>输入模特图、商品图和包含商品资料的创作要求，按所选画幅生成搭配图。</p>
      <dl><div><dt>生图模型</dt><dd>{{ workspace.integration.imageModel || '在 .env 中填写 IMAGE_API_KEY 与 IMAGE_MODEL' }}</dd></div></dl>
    </section>
    <section class="settings-card">
      <div class="settings-icon"><Check v-if="workspace.integration.agentReady" :size="22" /><Unplug v-else :size="22" /></div>
      <h2>搭配策划 Agent</h2>
      <span class="status-badge" :class="workspace.integration.agentReady ? 'succeeded' : 'interrupted'">{{ workspace.integration.agentReady ? '已配置' : '尚未配置' }}</span>
      <p>查询本店商品、读取真实资料并准备搭配方案，商家采纳后再生成图片。</p>
      <dl><div><dt>对话模型</dt><dd>{{ workspace.integration.agentModel || '在 .env 中填写 LLM_API_KEY 与 LLM_MODEL' }}</dd></div></dl>
    </section>
    <section class="settings-card">
      <div class="settings-icon"><Check v-if="workspace.searchStatus?.state === 'ready' && !workspace.searchStatus.failed" :size="22" /><Unplug v-else :size="22" /></div>
      <h2>商品语义检索</h2>
      <span class="status-badge" :class="workspace.searchStatus?.state === 'ready' ? 'succeeded' : 'interrupted'">{{ workspace.searchStatus?.state === 'ready' ? '已连接 Qdrant' : workspace.searchStatus?.state === 'preparing' ? '正在准备' : '尚未连接' }}</span>
      <p>根据自然语言要求查找本店商品。中文向量模型在本机运行，商品新增、修改和导入后自动同步索引。</p>
      <dl><div><dt>商品索引</dt><dd>{{ workspace.searchStatus?.indexed ?? 0 }}/{{ workspace.searchStatus?.total ?? 0 }}</dd></div><div><dt>模型</dt><dd>{{ workspace.searchStatus?.model || '等待服务连接' }}</dd></div><div><dt>向量维度</dt><dd>{{ workspace.searchStatus?.dimensions ?? '—' }}</dd></div></dl>
      <p v-if="workspace.searchStatus?.error" class="inline-notice">{{ workspace.searchStatus.error }}</p>
    </section>
  </div>
  <section class="setup-guide"><div class="section-label"><span><CircleHelp :size="18" />项目接入配置</span></div><p>Agent 与生图直接调用模型接口。在项目 <code>.env</code> 中填写接口密钥与模型名称，再重新启动服务。</p><pre>LLM_API_KEY=支持工具调用的对话模型密钥
LLM_MODEL=对话模型名称
IMAGE_API_KEY=支持参考图的生图模型密钥
IMAGE_MODEL=生图模型名称</pre><p>对话模型需要支持工具调用，生图模型需要支持传入参考图。密钥仅保存在服务端，各家接口的填写示例位于 <code>docs</code> 目录。</p></section>
</template>
