<script setup lang="ts">
import { owlLogo, owlLogoSrcset } from './owlLogo';
</script>

<template>
  <img class="owl-sign" :srcset="owlLogoSrcset" :src="owlLogo" alt="" aria-hidden="true" width="32" height="32" />
</template>

<style scoped>
.owl-sign { display: block; width: 1.7em; height: 1.7em; flex: none; object-fit: contain; }
</style>
