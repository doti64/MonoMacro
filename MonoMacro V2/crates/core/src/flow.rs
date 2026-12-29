//! Structure of a script: puts connections and step order into their
//! canonical form. Same result as `normalizeFlow` in the editor, but without
//! recursion so that a malformed file cannot exhaust the stack.

use crate::actions;
use crate::model::{Action, Connection};
use std::collections::{HashMap, HashSet};

enum Task<'a> {
    Visit(usize),
    /// Follow a connection (from, port, to).
    Follow(usize, &'static str, &'a str),
}

pub fn normalize(actions: &mut [Action], connections: &[Connection]) -> Vec<Connection> {
    let mut kept = Vec::new();
    let mut order = vec![0.0; actions.len()];
    {
        let index: HashMap<&str, usize> = actions.iter().enumerate().map(|(i, a)| (a.id.as_str(), i)).collect();
        let mut outgoing: HashMap<(usize, &str), &str> = HashMap::new();
        let mut incoming: HashSet<&str> = HashSet::new();
        for c in connections {
            let (Some(from), true) = (index.get(c.from.as_str()), index.contains_key(c.to.as_str())) else { continue };
            if !actions::def(&actions[*from].kind).has_output(&c.from_port) || !incoming.insert(&c.to) {
                continue;
            }
            outgoing.entry((*from, &c.from_port)).or_insert(&c.to);
        }

        let mut by_order: Vec<usize> = (0..actions.len()).collect();
        by_order.sort_by(|a, b| actions[*a].order.total_cmp(&actions[*b].order));
        let roots = by_order.iter().filter(|i| !incoming.contains(actions[**i].id.as_str()));

        let mut visited = vec![false; actions.len()];
        let mut count = 0.0;
        // Roots first; whatever is left (a cycle) is kept as well.
        for start in roots.chain(&by_order) {
            let mut stack = vec![Task::Visit(*start)];
            while let Some(task) = stack.pop() {
                let node = match task {
                    Task::Visit(node) => node,
                    Task::Follow(from, port, to) => {
                        let target = index[to];
                        if visited[target] {
                            continue;
                        }
                        let from = &actions[from].id;
                        kept.push(Connection { id: format!("{from}:{port}"), from: from.clone(), from_port: port.into(), to: to.into() });
                        target
                    }
                };
                if visited[node] {
                    continue;
                }
                visited[node] = true;
                order[node] = count;
                count += 1.0;
                // Nested branches come before the next step, so they are pushed last.
                let ports = actions::def(&actions[node].kind).outputs;
                let nested = ports.iter().filter(|p| p.nested);
                for port in nested.chain(ports.iter().filter(|p| !p.nested)).rev() {
                    if let Some(to) = outgoing.get(&(node, port.id)) {
                        stack.push(Task::Follow(node, port.id, to));
                    }
                }
            }
        }
    }
    for (a, n) in actions.iter_mut().zip(order) {
        a.order = n;
    }
    kept
}
