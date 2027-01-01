//! Resource ceilings and per-store state for the native Wasmtime engine.

use serde::Deserialize;
use wasmtime::{ResourceLimiter, StoreLimits, StoreLimitsBuilder};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LimitsConfig {
    pub(crate) startup_fuel: u64,
    pub(crate) call_fuel: u64,
    pub(crate) hostcall_copy_bytes: usize,
    pub(crate) memory_bytes: usize,
    pub(crate) table_elements: usize,
    pub(crate) memories: usize,
    pub(crate) tables: usize,
    pub(crate) instances: usize,
}

impl LimitsConfig {
    pub(crate) fn validate(self) -> Result<(), &'static str> {
        if self.startup_fuel == 0
            || self.call_fuel == 0
            || self.memory_bytes == 0
            || self.table_elements == 0
            || self.memories == 0
            || self.tables == 0
            || self.instances == 0
        {
            return Err("resource limits must be positive");
        }
        Ok(())
    }

    pub(crate) fn store_limits(self) -> StoreLimits {
        StoreLimitsBuilder::new()
            .memory_size(self.memory_bytes)
            .table_elements(self.table_elements)
            .memories(self.memories)
            .tables(self.tables)
            .instances(self.instances)
            .build()
    }

    pub(crate) fn aggregate_memory_bytes(self) -> usize {
        self.memory_bytes.saturating_mul(self.memories)
    }
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Lifetime {
    PerCall,
    Persistent,
}

pub(crate) struct GuestState {
    limits: StoreLimits,
    total_memory_bytes: usize,
    aggregate_memory_bytes: usize,
    hostcall_used: usize,
    hostcall_budget: usize,
}

impl GuestState {
    pub(crate) fn new(limits: LimitsConfig) -> Self {
        Self {
            limits: limits.store_limits(),
            total_memory_bytes: 0,
            aggregate_memory_bytes: limits.aggregate_memory_bytes(),
            hostcall_used: 0,
            hostcall_budget: limits.hostcall_copy_bytes,
        }
    }

    pub(crate) fn reset_hostcall_budget(&mut self) {
        self.hostcall_used = 0;
    }

    pub(crate) fn charge_hostcall(&mut self, bytes: usize, what: &str) -> wasmtime::Result<()> {
        let total = self.hostcall_used.saturating_add(bytes);
        if total > self.hostcall_budget {
            return Err(wasmtime::Error::msg(format!(
                "host import {what} would pass the {}-byte copy budget",
                self.hostcall_budget
            )));
        }
        self.hostcall_used = total;
        Ok(())
    }
}

impl ResourceLimiter for GuestState {
    fn memory_growing(
        &mut self,
        current: usize,
        desired: usize,
        maximum: Option<usize>,
    ) -> wasmtime::Result<bool> {
        if !self.limits.memory_growing(current, desired, maximum)? {
            return Ok(false);
        }
        let total = self.total_memory_bytes.saturating_sub(current);
        if total.saturating_add(desired) > self.aggregate_memory_bytes {
            return Ok(false);
        }
        self.total_memory_bytes = total.saturating_add(desired);
        Ok(true)
    }

    fn table_growing(
        &mut self,
        current: usize,
        desired: usize,
        maximum: Option<usize>,
    ) -> wasmtime::Result<bool> {
        self.limits.table_growing(current, desired, maximum)
    }

    fn instances(&self) -> usize {
        self.limits.instances()
    }

    fn tables(&self) -> usize {
        self.limits.tables()
    }

    fn memories(&self) -> usize {
        self.limits.memories()
    }
}
