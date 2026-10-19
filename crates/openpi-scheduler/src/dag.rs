use petgraph::algo::toposort;
use petgraph::graph::{DiGraph, NodeIndex};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskStep {
    pub id: String,
    pub title: String,
    pub prompt: String,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub tools: Vec<String>,
}

pub struct DagEngine {
    graph: DiGraph<TaskStep, ()>,
    node_indices: HashMap<String, NodeIndex>,
}

impl DagEngine {
    pub fn new() -> Self {
        Self {
            graph: DiGraph::new(),
            node_indices: HashMap::new(),
        }
    }

    pub fn from_steps(steps: &[TaskStep]) -> anyhow::Result<Self> {
        let mut engine = Self::new();
        for step in steps {
            anyhow::ensure!(!step.id.trim().is_empty(), "Task step id must not be empty");
            anyhow::ensure!(
                !engine.node_indices.contains_key(&step.id),
                "Duplicate task step id: {}",
                step.id
            );
            let idx = engine.graph.add_node(step.clone());
            engine.node_indices.insert(step.id.clone(), idx);
        }

        for step in steps {
            for dep in &step.depends_on {
                if let (Some(&parent), Some(&child)) = (
                    engine.node_indices.get(dep),
                    engine.node_indices.get(&step.id),
                ) {
                    engine.graph.add_edge(parent, child, ());
                } else {
                    anyhow::bail!("Step {} depends on unknown step {}", step.id, dep);
                }
            }
        }

        Ok(engine)
    }

    /// Topologically sorts the steps into executable sequence
    pub fn plan_execution(&self) -> Result<Vec<TaskStep>, String> {
        match toposort(&self.graph, None) {
            Ok(nodes) => Ok(nodes
                .into_iter()
                .map(|idx| self.graph[idx].clone())
                .collect()),
            Err(_) => Err("Cycle detected in DAG task steps".to_string()),
        }
    }
}

impl Default for DagEngine {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(id: &str, depends_on: &[&str]) -> TaskStep {
        TaskStep {
            id: id.into(),
            title: id.into(),
            prompt: "work".into(),
            depends_on: depends_on.iter().map(|s| (*s).into()).collect(),
            tools: vec![],
        }
    }

    #[test]
    fn duplicate_ids_cannot_silently_rebind_dependencies() {
        let steps = [step("a", &[]), step("b", &["a"]), step("a", &[])];
        assert!(DagEngine::from_steps(&steps).is_err());
    }

    #[test]
    fn blank_step_ids_are_rejected() {
        assert!(DagEngine::from_steps(&[step(" ", &[])]).is_err());
        assert!(DagEngine::from_steps(&[step("", &[])]).is_err());
    }

    #[test]
    fn invalid_dependencies_and_cycles_remain_errors() {
        assert!(DagEngine::from_steps(&[step("a", &["missing"])]).is_err());
        let engine = DagEngine::from_steps(&[step("a", &["b"]), step("b", &["a"])]).unwrap();
        assert!(engine.plan_execution().is_err());
    }
}
