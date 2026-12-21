//! Strict-cap bounded counter and LRU maps with dedicated overflow/eviction counters.

use std::{borrow::Borrow, collections::HashMap, hash::Hash};

/// Upper bound on eager `HashMap` / `Vec` preallocation for large configured caps.
const MAX_EAGER_PREALLOC: usize = 1024;

/// Cardinality-bounded counter map with a dedicated `overflow` counter.
///
/// Guarantees `self.len() <= self.cap()` at all times. Excess distinct keys
/// never synthesize a magic `"__overflow__"` entry; their counts accumulate in
/// [`Self::overflow`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BoundedCounterMap<K: Eq + Hash> {
    entries: HashMap<K, u64>,
    cap: usize,
    overflow: u64,
}

impl<K: Eq + Hash> BoundedCounterMap<K> {
    /// Creates an empty bounded counter map storing at most `cap` distinct keys.
    #[must_use]
    pub fn new(cap: usize) -> Self {
        Self {
            entries: HashMap::with_capacity(cap.min(MAX_EAGER_PREALLOC)),
            cap,
            overflow: 0,
        }
    }

    /// Returns the maximum number of distinct keys tracked in this map.
    #[must_use]
    pub const fn cap(&self) -> usize {
        self.cap
    }

    /// Returns the number of currently tracked distinct keys (`<= cap`).
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Returns `true` when no keys are currently tracked.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Returns the total count redirected to overflow after reaching `cap`.
    #[must_use]
    pub const fn overflow(&self) -> u64 {
        self.overflow
    }

    /// Increments `key` by `1`.
    ///
    /// Returns `true` when counted in a tracked entry, or `false` when routed
    /// to [`Self::overflow`].
    pub fn increment(&mut self, key: K) -> bool {
        self.add(key, 1)
    }

    /// Adds `delta` to `key`, routing to [`Self::overflow`] if `key` is new and
    /// `self.len() >= self.cap()`.
    ///
    /// Returns `true` when counted in a tracked entry, or `false` when routed
    /// to [`Self::overflow`].
    pub fn add(&mut self, key: K, delta: u64) -> bool {
        if delta == 0 {
            return self.entries.contains_key(&key);
        }
        if let Some(count) = self.entries.get_mut(&key) {
            *count = count.saturating_add(delta);
            return true;
        }
        if self.entries.len() < self.cap {
            let _ = self.entries.insert(key, delta);
            return true;
        }
        self.overflow = self.overflow.saturating_add(delta);
        false
    }

    /// Increments a borrowed key by `1`, avoiding key allocation when `key` is
    /// already tracked or when the map is full.
    pub fn increment_ref<Q>(&mut self, key: &Q) -> bool
    where
        K: Borrow<Q>,
        Q: Eq + Hash + ToOwned<Owned = K> + ?Sized,
    {
        self.add_ref(key, 1)
    }

    /// Adds `delta` to a borrowed key, avoiding key allocation when `key` is
    /// already tracked or when the map is full.
    pub fn add_ref<Q>(&mut self, key: &Q, delta: u64) -> bool
    where
        K: Borrow<Q>,
        Q: Eq + Hash + ToOwned<Owned = K> + ?Sized,
    {
        if delta == 0 {
            return self.entries.contains_key(key);
        }
        if let Some(count) = self.entries.get_mut(key) {
            *count = count.saturating_add(delta);
            return true;
        }
        if self.entries.len() < self.cap {
            let _ = self.entries.insert(key.to_owned(), delta);
            return true;
        }
        self.overflow = self.overflow.saturating_add(delta);
        false
    }

    /// Returns the count recorded for `key`, or `0` if not tracked.
    #[must_use]
    pub fn get<Q>(&self, key: &Q) -> u64
    where
        K: Borrow<Q>,
        Q: Eq + Hash + ?Sized,
    {
        self.entries.get(key).copied().unwrap_or(0)
    }

    /// Returns whether `key` is currently tracked as an entry.
    #[must_use]
    pub fn contains_key<Q>(&self, key: &Q) -> bool
    where
        K: Borrow<Q>,
        Q: Eq + Hash + ?Sized,
    {
        self.entries.contains_key(key)
    }

    /// Returns the saturating sum of all tracked counts plus [`Self::overflow`].
    #[must_use]
    pub fn total(&self) -> u64 {
        self.entries
            .values()
            .copied()
            .fold(self.overflow, u64::saturating_add)
    }

    /// Iterates over all tracked `(key, count)` pairs.
    pub fn iter(&self) -> impl Iterator<Item = (&K, u64)> {
        self.entries.iter().map(|(key, &count)| (key, count))
    }

    /// Removes all tracked entries and resets [`Self::overflow`] to `0`.
    pub fn clear(&mut self) {
        self.entries.clear();
        self.overflow = 0;
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct LruNode<K, V> {
    key: K,
    value: V,
    prev: Option<usize>,
    next: Option<usize>,
}

/// Strict-cap O(1) LRU map with a dedicated `evicted` counter.
///
/// Uses an indexed doubly-linked list in safe Rust (`#![forbid(unsafe_code)]`)
/// and guarantees `self.len() <= self.cap()` at all times.
#[derive(Clone, Debug)]
pub struct BoundedLruMap<K: Clone + Eq + Hash, V> {
    nodes: Vec<Option<LruNode<K, V>>>,
    free: Vec<usize>,
    index: HashMap<K, usize>,
    head: Option<usize>,
    tail: Option<usize>,
    cap: usize,
    evicted: u64,
}

impl<K: Clone + Eq + Hash, V> BoundedLruMap<K, V> {
    /// Creates an empty LRU map retaining at most `cap` entries.
    #[must_use]
    pub fn new(cap: usize) -> Self {
        let initial = cap.min(MAX_EAGER_PREALLOC);
        Self {
            nodes: Vec::with_capacity(initial),
            free: Vec::new(),
            index: HashMap::with_capacity(initial),
            head: None,
            tail: None,
            cap,
            evicted: 0,
        }
    }

    /// Returns the maximum number of entries retained by this LRU map.
    #[must_use]
    pub const fn cap(&self) -> usize {
        self.cap
    }

    /// Returns the number of currently retained entries (`<= cap`).
    #[must_use]
    pub fn len(&self) -> usize {
        self.index.len()
    }

    /// Returns `true` when the map has no entries.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.index.is_empty()
    }

    /// Returns the cumulative count of entries evicted due to capacity limits.
    #[must_use]
    pub const fn evicted(&self) -> u64 {
        self.evicted
    }

    /// Returns whether `key` is present without altering recency order.
    #[must_use]
    pub fn contains_key<Q>(&self, key: &Q) -> bool
    where
        K: Borrow<Q>,
        Q: Eq + Hash + ?Sized,
    {
        self.index.contains_key(key)
    }

    /// Returns an immutable reference to `key`'s value without altering recency.
    #[must_use]
    pub fn peek<Q>(&self, key: &Q) -> Option<&V>
    where
        K: Borrow<Q>,
        Q: Eq + Hash + ?Sized,
    {
        let &idx = self.index.get(key)?;
        self.nodes
            .get(idx)
            .and_then(Option::as_ref)
            .map(|node| &node.value)
    }

    /// Returns a mutable reference to `key`'s value and promotes it to most-recently-used.
    pub fn get_mut<Q>(&mut self, key: &Q) -> Option<&mut V>
    where
        K: Borrow<Q>,
        Q: Eq + Hash + ?Sized,
    {
        let idx = *self.index.get(key)?;
        self.move_to_front(idx);
        self.nodes
            .get_mut(idx)
            .and_then(Option::as_mut)
            .map(|node| &mut node.value)
    }

    /// Inserts or replaces `(key, value)` as most-recently-used, evicting the
    /// least-recently-used entry if full.
    ///
    /// Returns the previous value if `key` already existed. When `cap == 0`,
    /// increments [`Self::evicted`] and returns `None`.
    pub fn insert(&mut self, key: K, value: V) -> Option<V> {
        if self.cap == 0 {
            self.evicted = self.evicted.saturating_add(1);
            return None;
        }
        if let Some(&idx) = self.index.get(&key) {
            self.move_to_front(idx);
            if let Some(node) = self.nodes.get_mut(idx).and_then(Option::as_mut) {
                return Some(std::mem::replace(&mut node.value, value));
            }
        }
        if self.index.len() >= self.cap {
            let _ = self.evict_lru();
        }
        let _ = self.push_new_front(key, value);
        None
    }

    /// Promotes and returns a mutable reference to an existing entry, or inserts
    /// a newly created value (evicting LRU if full) and returns a mutable reference.
    ///
    /// Returns `None` only when `cap == 0` (recording one eviction).
    pub fn get_or_insert_with<F: FnOnce() -> V>(&mut self, key: K, make: F) -> Option<&mut V> {
        if self.cap == 0 {
            self.evicted = self.evicted.saturating_add(1);
            return None;
        }
        let idx = if let Some(&existing) = self.index.get(&key) {
            self.move_to_front(existing);
            existing
        } else {
            if self.index.len() >= self.cap {
                let _ = self.evict_lru();
            }
            self.push_new_front(key, make())
        };
        self.nodes
            .get_mut(idx)
            .and_then(Option::as_mut)
            .map(|node| &mut node.value)
    }

    /// Removes `key` without incrementing [`Self::evicted`].
    pub fn remove<Q>(&mut self, key: &Q) -> Option<V>
    where
        K: Borrow<Q>,
        Q: Eq + Hash + ?Sized,
    {
        let idx = self.index.remove(key)?;
        self.detach_and_take(idx).map(|node| node.value)
    }

    /// Iterates over retained `(key, value)` pairs from most-recently-used to least-recently-used.
    #[must_use]
    pub fn iter(&self) -> LruIter<'_, K, V> {
        LruIter {
            nodes: &self.nodes,
            current: self.head,
        }
    }

    /// Clears all retained entries and resets [`Self::evicted`] to `0`.
    pub fn clear(&mut self) {
        self.nodes.clear();
        self.free.clear();
        self.index.clear();
        self.head = None;
        self.tail = None;
        self.evicted = 0;
    }

    fn push_new_front(&mut self, key: K, value: V) -> usize {
        let old_head = self.head;
        let node = LruNode {
            key: key.clone(),
            value,
            prev: None,
            next: old_head,
        };
        let idx = if let Some(slot) = self.free.pop() {
            if let Some(cell) = self.nodes.get_mut(slot) {
                *cell = Some(node);
                slot
            } else {
                let new_slot = self.nodes.len();
                self.nodes.push(Some(node));
                new_slot
            }
        } else {
            let new_slot = self.nodes.len();
            self.nodes.push(Some(node));
            new_slot
        };

        if let Some(head_idx) = old_head {
            if let Some(head_node) = self.nodes.get_mut(head_idx).and_then(Option::as_mut) {
                head_node.prev = Some(idx);
            }
        } else {
            self.tail = Some(idx);
        }
        self.head = Some(idx);
        let _ = self.index.insert(key, idx);
        idx
    }

    fn move_to_front(&mut self, idx: usize) {
        if self.head == Some(idx) {
            return;
        }
        let (prev, next) = match self.nodes.get(idx).and_then(Option::as_ref) {
            Some(node) => (node.prev, node.next),
            None => return,
        };
        if let Some(prev_idx) = prev
            && let Some(prev_node) = self.nodes.get_mut(prev_idx).and_then(Option::as_mut)
        {
            prev_node.next = next;
        }
        if let Some(next_idx) = next {
            if let Some(next_node) = self.nodes.get_mut(next_idx).and_then(Option::as_mut) {
                next_node.prev = prev;
            }
        } else {
            self.tail = prev;
        }

        let old_head = self.head;
        if let Some(node) = self.nodes.get_mut(idx).and_then(Option::as_mut) {
            node.prev = None;
            node.next = old_head;
        }
        if let Some(head_idx) = old_head {
            if let Some(head_node) = self.nodes.get_mut(head_idx).and_then(Option::as_mut) {
                head_node.prev = Some(idx);
            }
        } else {
            self.tail = Some(idx);
        }
        self.head = Some(idx);
    }

    fn evict_lru(&mut self) -> bool {
        let Some(tail_idx) = self.tail else {
            return false;
        };
        if let Some(node) = self.detach_and_take(tail_idx) {
            let _ = self.index.remove(&node.key);
            self.evicted = self.evicted.saturating_add(1);
            return true;
        }
        false
    }

    fn detach_and_take(&mut self, idx: usize) -> Option<LruNode<K, V>> {
        let node = self.nodes.get_mut(idx)?.take()?;
        if let Some(prev_idx) = node.prev {
            if let Some(prev_node) = self.nodes.get_mut(prev_idx).and_then(Option::as_mut) {
                prev_node.next = node.next;
            }
        } else {
            self.head = node.next;
        }
        if let Some(next_idx) = node.next {
            if let Some(next_node) = self.nodes.get_mut(next_idx).and_then(Option::as_mut) {
                next_node.prev = node.prev;
            }
        } else {
            self.tail = node.prev;
        }
        self.free.push(idx);
        Some(node)
    }
}

impl<'a, K: Clone + Eq + Hash, V> IntoIterator for &'a BoundedLruMap<K, V> {
    type Item = (&'a K, &'a V);
    type IntoIter = LruIter<'a, K, V>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

/// Iterator over [`BoundedLruMap`] entries in MRU-to-LRU order.
#[derive(Debug)]
pub struct LruIter<'a, K, V> {
    nodes: &'a [Option<LruNode<K, V>>],
    current: Option<usize>,
}

impl<'a, K, V> Iterator for LruIter<'a, K, V> {
    type Item = (&'a K, &'a V);

    fn next(&mut self) -> Option<Self::Item> {
        let idx = self.current?;
        let node = self.nodes.get(idx)?.as_ref()?;
        self.current = node.next;
        Some((&node.key, &node.value))
    }
}
