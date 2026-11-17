<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ArrowLeft, Download } from '@lucide/vue'
import type { DiagnosticMessage, DiagnosticStatus } from '../../main/diagnostics'
import { sendRuntimeMessage } from '../../main/messaging'

defineEmits<{ back: [] }>()
const state = ref<DiagnosticStatus>()
const busy = ref(false)
const message = ref('尚未启用')
const error = ref('')
let timer: number | undefined
const summary = computed(() => {
  if (busy.value) return message.value
  if (error.value) return '操作未完成。'
  if (state.value?.phase === 'saved') return state.value.joined ? '已保存。复现问题后可再次保存。' : '已保存。'
  if (state.value?.phase === 'partial') return '已部分保存，缺失项见诊断目录中的 manifest.json。'
  if (state.value?.phase === 'failed') return '采集或保存失败，请查看错误后重试。'
  if (state.value?.phase === 'stopped') return '已停止采集。'
  if (state.value?.joined) return '采集已开启，复现问题后再点一次保存。'
  return '尚未启用'
})
async function request(action: DiagnosticMessage): Promise<void> {
  const response = await sendRuntimeMessage<DiagnosticStatus>(action)
  if (!response.ok) throw new Error(response.error)
  state.value = response.data
}
async function refresh() {
  try { await request({ type: 'DIAGNOSTICS_STATUS' }) } catch { /* 用户操作时显示明确错误。 */ }
}
async function collectAndSave() {
  busy.value = true; error.value = ''
  try {
    if (!state.value?.joined) { message.value = '正在启用采集…'; await request({ type: 'DIAGNOSTICS_START' }) }
    message.value = '正在采集页面与前端代码…'
    await request({ type: 'DIAGNOSTICS_SNAPSHOT' })
    message.value = '正在保存…'
    await request({ type: 'DIAGNOSTICS_SAVE' })
    message.value = state.value?.phase === 'saved' ? '已保存。采集仍开启，复现问题后可再次保存。'
      : state.value?.phase === 'partial' ? '已部分保存，缺失项见诊断目录中的 manifest.json。'
      : '保存失败，请查看错误后重试。'
  } catch (reason) { error.value = reason instanceof Error ? reason.message : String(reason) }
  finally { busy.value = false }
}
async function stop() {
  busy.value = true; error.value = ''
  try { await request({ type: 'DIAGNOSTICS_STOP' }); message.value = '已停止采集。' }
  catch (reason) { error.value = reason instanceof Error ? reason.message : String(reason) }
  finally { busy.value = false }
}
onMounted(() => { void refresh(); timer = window.setInterval(() => { if (!busy.value) void refresh() }, 1500) })
onBeforeUnmount(() => window.clearInterval(timer))
</script>

<template>
  <section class="cg-page cg-diagnostic-page">
    <div class="cg-site-page__topbar">
      <button class="cg-ghost-btn cg-ghost-btn--icon" type="button" aria-label="返回" @click="$emit('back')"><ArrowLeft :size="16" /></button>
      <div class="cg-site-page__title"><h2>诊断</h2></div>
    </div>
    <button class="cg-primary-btn cg-diagnostic-save" type="button" :disabled="busy" @click="collectAndSave"><Download :size="16" />采集并保存诊断</button>
    <p class="cg-diagnostic-copy" role="status" aria-live="polite">{{ summary }}</p>
    <p v-if="state?.result?.directory" class="cg-diagnostic-copy">{{ state.result.directory }}</p>
    <p v-if="error || state?.error || (state?.phase === 'failed' && state.result?.errors[0])" class="cg-diagnostic-error" role="alert">{{ error || state?.error || state?.result?.errors[0] }}</p>
    <div class="cg-diagnostic-tools">
      <button v-if="state?.joined" class="cg-ghost-btn" type="button" :disabled="busy" @click="stop">停止采集</button>
    </div>
  </section>
</template>
