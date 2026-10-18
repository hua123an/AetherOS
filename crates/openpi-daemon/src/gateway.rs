//! 统一执行网关 (Execution Gateway)
//!
//! 核心原则：
//! 1. Principle 1 冻结底层 Execution Core，所有个人智能层的意图必须且只能通过此网关穿透。
//! 2. 强制超时、并发、工具调用次数和强停；拒绝尚未支持的 CPU/内存/精确输出隔离请求。
//! 3. 联动 CircuitBreaker 与 ResourceBudgetManager：
//!    - 熔断期严禁非人工确认的行动；
//!    - 预算不足直接阻断并拒绝。

use openpi_safety::{
    budget::{BudgetCategory, ResourceBudgetManager},
    circuit_breaker::{CircuitBreaker, ExecutionConstraint},
    decision::DiscreteDecisionAction,
    invariants::InvariantGuard,
};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Instant;

/// 底层执行核心的异步分发器：由 daemon 在启动后注入，返回真实 token 消耗。
#[derive(Debug, Clone)]
pub struct DispatchOutput {
    pub text: String,
    pub tokens_used: u64,
}

pub type DispatcherFuture =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<DispatchOutput, String>> + Send>>;
pub type Dispatcher = Arc<dyn Fn(PersonalExecutionRequest) -> DispatcherFuture + Send + Sync>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalExecutionRequest {
    #[serde(default)]
    pub cwd: Option<String>,
    pub goal_id: Option<String>,
    pub action: String,
    pub priority: String,
    pub context: String,
    pub permission: String,
    pub is_read_only: bool,
    pub has_user_confirmation: bool,
    pub estimated_tokens: u64,
    pub constraint: ExecutionConstraint,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionGatewayResult {
    pub success: bool,
    pub message: String,
    pub result: Option<String>,
    pub tokens_used: u64,
    pub duration_ms: u64,
}

#[derive(Clone)]
pub struct ExecutionGateway {
    pub circuit_breaker: Arc<CircuitBreaker>,
    pub budget_manager: Arc<ResourceBudgetManager>,
    /// 底层执行核心的分发器；未注入时拒绝执行，不报告虚假成功。
    dispatcher: Arc<RwLock<Option<Dispatcher>>>,
    active_limits: Arc<Mutex<Vec<u32>>>,
}

struct GatewayPermit {
    active: Arc<Mutex<Vec<u32>>>,
    limit: u32,
}
impl Drop for GatewayPermit {
    fn drop(&mut self) {
        if let Ok(mut active) = self.active.lock() {
            if let Some(index) = active.iter().position(|n| *n == self.limit) {
                active.remove(index);
            }
        }
    }
}
struct ReservationGuard {
    budget: Arc<ResourceBudgetManager>,
    id: String,
}
impl Drop for ReservationGuard {
    fn drop(&mut self) {
        let _ = self.budget.release(&self.id);
    }
}
fn validate_resource_envelope(c: &ExecutionConstraint) -> Result<(), String> {
    if c.cpu_quota.is_some() || c.memory_limit_mb != 0 || c.output_limit_bytes != 0 {
        return Err("unsupported resource isolation: CPU, memory and exact aggregate output limits require an isolated worker; request refused".into());
    }
    if c.retry_budget != 0 || c.recursive_agent_depth != 0 {
        return Err(
            "unsupported action retry or recursive-agent constraint; request refused".into(),
        );
    }
    if c.concurrency_limit == 0 || c.concurrency_limit > 3 {
        return Err("concurrency limit must be between 1 and 3".into());
    }
    Ok(())
}

impl ExecutionGateway {
    pub fn new(
        circuit_breaker: Arc<CircuitBreaker>,
        budget_manager: Arc<ResourceBudgetManager>,
    ) -> Self {
        Self {
            circuit_breaker,
            budget_manager,
            dispatcher: Arc::new(RwLock::new(None)),
            active_limits: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// 注入真实分发器：让网关真正穿透到执行核心。
    pub fn set_dispatcher(&self, dispatcher: Dispatcher) {
        if let Ok(mut guard) = self.dispatcher.write() {
            *guard = Some(dispatcher);
        }
    }

    /// 穿透网关执行意图
    pub async fn execute(
        &self,
        request: PersonalExecutionRequest,
    ) -> Result<ExecutionGatewayResult, String> {
        let start = Instant::now();
        if request.constraint.global_kill_switch {
            return Err("global kill switch is enabled".into());
        }
        if request.constraint.tool_call_limit == 0 {
            return Err("tool call limit must be positive".into());
        }

        validate_resource_envelope(&request.constraint)?;
        let dispatcher = self
            .dispatcher
            .read()
            .map_err(|_| "dispatcher lock poisoned")?
            .clone()
            .ok_or("execution dispatcher is not configured")?;
        let _permit = {
            let mut active = self
                .active_limits
                .lock()
                .map_err(|_| "concurrency lock poisoned")?;
            let limit = request.constraint.concurrency_limit;
            let effective = active.iter().copied().min().unwrap_or(3).min(limit).min(3);
            if active.len() >= effective as usize {
                return Err("gateway concurrency limit reached".into());
            }
            active.push(limit);
            GatewayPermit {
                active: self.active_limits.clone(),
                limit,
            }
        };

        // 1. Invariant 7: 确保来自网关
        InvariantGuard::assert_gateway_execution(true)
            .map_err(|e| format!("Security check failed: {}", e))?;

        // 2. Invariant 1: 确保可终止性与有效超时
        InvariantGuard::assert_cancellable(true, request.constraint.timeout_ms)
            .map_err(|e| format!("Invariant 1 violation: {}", e))?;

        // 3. Invariant 2: 权限边界检查
        InvariantGuard::assert_permission_boundary(
            &request.action,
            request.is_read_only,
            request.has_user_confirmation,
        )
        .map_err(|e| format!("Permission violation: {}", e))?;

        // 4. Invariant 10: 熔断降级检查
        let action_type = if request.is_read_only {
            DiscreteDecisionAction::Monitor
        } else {
            DiscreteDecisionAction::Execute
        };
        InvariantGuard::assert_degrade_state(&self.circuit_breaker, &action_type)
            .map_err(|e| format!("Circuit breaker blocked action: {}", e))?;

        // 5. Invariant 5: 资源预算预扣 (Reserve)
        let reservation_id = self
            .budget_manager
            .reserve(BudgetCategory::AgentLoop, request.estimated_tokens)
            .map_err(|e| format!("Budget reservation failed: {}", e))?;

        let _reservation_guard = ReservationGuard {
            budget: self.budget_manager.clone(),
            id: reservation_id.clone(),
        };
        // Dispatcher and all its children are dropped on timeout/cancellation.
        let timeout_duration = std::time::Duration::from_millis(request.constraint.timeout_ms);
        let action_name = request.action.clone();
        let execution_fut = dispatcher(request);

        let result = match tokio::time::timeout(timeout_duration, execution_fut).await {
            Ok(Ok(output)) => {
                // 成功：上报计量 Meter（真实消耗优先，缺省回退到预估）
                let actual_used = output.tokens_used;
                let _ = self.budget_manager.meter(&reservation_id, actual_used);
                self.circuit_breaker.record_success();

                Ok(ExecutionGatewayResult {
                    success: true,
                    message: format!("Successfully dispatched action: {}", action_name),
                    result: Some(output.text),
                    tokens_used: actual_used,
                    duration_ms: start.elapsed().as_millis() as u64,
                })
            }
            Ok(Err(err)) => {
                // 执行失败：释放未用配额，记录熔断器失败
                let _ = self.budget_manager.release(&reservation_id);
                self.circuit_breaker.record_failure();
                Err(format!("Execution failed: {}", err))
            }
            Err(_) => {
                // 超时中断：释放配额，触发熔断器失败
                let _ = self.budget_manager.release(&reservation_id);
                self.circuit_breaker.record_failure();
                Err(format!(
                    "Execution timed out after {}ms",
                    timeout_duration.as_millis()
                ))
            }
        };

        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use openpi_safety::circuit_breaker::CircuitBreakerConfig;

    #[tokio::test]
    async fn test_execution_gateway_flow() {
        let cb = Arc::new(CircuitBreaker::new(CircuitBreakerConfig::default()));
        let budget = Arc::new(ResourceBudgetManager::new(100_000));
        let gateway = ExecutionGateway::new(cb, budget);

        let req = PersonalExecutionRequest {
            cwd: None,
            goal_id: Some("goal_1".into()),
            action: "read_analysis".into(),
            priority: "high".into(),
            context: "analyzing test logs".into(),
            permission: "read_only".into(),
            is_read_only: true,
            has_user_confirmation: false,
            estimated_tokens: 100,
            constraint: ExecutionConstraint::default(),
        };

        assert!(gateway
            .execute(req.clone())
            .await
            .unwrap_err()
            .contains("not configured"));
        gateway.set_dispatcher(Arc::new(|_| {
            Box::pin(async {
                Ok(DispatchOutput {
                    text: String::new(),
                    tokens_used: 0,
                })
            })
        }));
        let res = gateway.execute(req).await.unwrap();
        assert!(res.success);
    }

    fn read_only_req() -> PersonalExecutionRequest {
        PersonalExecutionRequest {
            cwd: None,
            goal_id: None,
            action: "proactive:test".into(),
            priority: "normal".into(),
            context: "objective".into(),
            permission: "read_only".into(),
            is_read_only: true,
            has_user_confirmation: false,
            estimated_tokens: 100,
            constraint: ExecutionConstraint::default(),
        }
    }

    #[tokio::test]
    async fn test_gateway_uses_injected_dispatcher() {
        let cb = Arc::new(CircuitBreaker::new(CircuitBreakerConfig::default()));
        let budget = Arc::new(ResourceBudgetManager::new(100_000));
        let gateway = ExecutionGateway::new(cb, budget);

        // 注入一个返回真实 token 数的分发器
        gateway.set_dispatcher(Arc::new(|_req: PersonalExecutionRequest| {
            Box::pin(async {
                Ok::<DispatchOutput, String>(DispatchOutput {
                    text: "real answer".into(),
                    tokens_used: 1234,
                })
            })
        }));

        let res = gateway.execute(read_only_req()).await.unwrap();
        assert!(res.success);
        assert_eq!(res.tokens_used, 1234);
        assert_eq!(res.result.as_deref(), Some("real answer"));
        // 真实消耗已通过 Meter 入账（不再是 0）
        assert!(gateway.budget_manager.report().execution_used >= 1234);
    }

    #[tokio::test]
    async fn test_gateway_blocks_write_when_circuit_open() {
        let cb = Arc::new(CircuitBreaker::new(CircuitBreakerConfig::default()));
        for _ in 0..6 {
            cb.record_failure();
        }
        let budget = Arc::new(ResourceBudgetManager::new(100_000));
        let gateway = ExecutionGateway::new(cb, budget);

        gateway.set_dispatcher(Arc::new(|_| {
            Box::pin(async {
                Ok(DispatchOutput {
                    text: String::new(),
                    tokens_used: 0,
                })
            })
        }));
        // 写操作（Execute）在熔断态被阻断
        let mut write_req = read_only_req();
        write_req.is_read_only = false;
        write_req.has_user_confirmation = true;
        write_req.action = "write_something".into();
        let err = gateway.execute(write_req).await.unwrap_err();
        assert!(err.contains("Circuit breaker"), "unexpected error: {err}");
    }

    #[tokio::test]
    async fn test_gateway_allows_read_only_when_circuit_open() {
        let cb = Arc::new(CircuitBreaker::new(CircuitBreakerConfig::default()));
        for _ in 0..6 {
            cb.record_failure();
        }
        let budget = Arc::new(ResourceBudgetManager::new(100_000));
        let gateway = ExecutionGateway::new(cb, budget);

        // 只读观察在熔断态仍被允许（不变量 10：只观察、不行动）
        gateway.set_dispatcher(Arc::new(|_| {
            Box::pin(async {
                Ok(DispatchOutput {
                    text: String::new(),
                    tokens_used: 0,
                })
            })
        }));
        assert!(gateway.execute(read_only_req()).await.is_ok());
    }
    #[tokio::test]
    async fn unsupported_resources_fail_before_dispatch() {
        let gateway = ExecutionGateway::new(
            Arc::new(CircuitBreaker::with_default_config()),
            Arc::new(ResourceBudgetManager::new(100_000)),
        );
        let called = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = called.clone();
        gateway.set_dispatcher(Arc::new(move |_| {
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async {
                Ok(DispatchOutput {
                    text: String::new(),
                    tokens_used: 0,
                })
            })
        }));
        for field in 0..6 {
            let mut req = read_only_req();
            match field {
                0 => req.constraint.cpu_quota = Some(0.0),
                1 => req.constraint.memory_limit_mb = 1,
                2 => req.constraint.output_limit_bytes = 1,
                3 => req.constraint.concurrency_limit = 0,
                4 => req.constraint.retry_budget = 1,
                _ => req.constraint.recursive_agent_depth = 1,
            }
            assert!(gateway.execute(req).await.is_err());
        }
        assert_eq!(called.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(gateway.budget_manager.report().execution_reserved, 0);
    }
    #[tokio::test]
    async fn concurrency_cap_and_cancel_release_resources() {
        let gateway = ExecutionGateway::new(
            Arc::new(CircuitBreaker::with_default_config()),
            Arc::new(ResourceBudgetManager::new(100_000)),
        );
        gateway.set_dispatcher(Arc::new(|_| {
            Box::pin(async {
                tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                Ok(DispatchOutput {
                    text: String::new(),
                    tokens_used: 0,
                })
            })
        }));
        let mut req = read_only_req();
        req.constraint.concurrency_limit = 1;
        let clone = gateway.clone();
        let running = tokio::spawn(async move { clone.execute(req).await });
        for _ in 0..100 {
            if gateway.budget_manager.report().execution_reserved > 0 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        }
        assert!(gateway
            .execute(read_only_req())
            .await
            .unwrap_err()
            .contains("concurrency"));
        running.abort();
        let _ = running.await;
        assert_eq!(gateway.budget_manager.report().execution_reserved, 0);
        assert!(gateway.active_limits.lock().unwrap().is_empty());
        gateway.set_dispatcher(Arc::new(|_| {
            Box::pin(async {
                Ok(DispatchOutput {
                    text: String::new(),
                    tokens_used: 0,
                })
            })
        }));
        assert_eq!(
            gateway.execute(read_only_req()).await.unwrap().tokens_used,
            0
        );
    }

    #[tokio::test]
    async fn dispatcher_error_is_not_reported_as_success() {
        let gateway = ExecutionGateway::new(
            Arc::new(CircuitBreaker::with_default_config()),
            Arc::new(ResourceBudgetManager::new(100_000)),
        );
        gateway.set_dispatcher(Arc::new(|_| {
            Box::pin(async { Err::<DispatchOutput, String>("worker failed".into()) })
        }));
        let error = gateway.execute(read_only_req()).await.unwrap_err();
        assert!(error.contains("worker failed"));
        assert_eq!(gateway.budget_manager.report().execution_reserved, 0);
    }

    #[tokio::test]
    async fn dispatcher_timeout_is_reported_and_releases_budget() {
        let gateway = ExecutionGateway::new(
            Arc::new(CircuitBreaker::with_default_config()),
            Arc::new(ResourceBudgetManager::new(100_000)),
        );
        gateway.set_dispatcher(Arc::new(|_| {
            Box::pin(async {
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                Ok(DispatchOutput {
                    text: "late".into(),
                    tokens_used: 1,
                })
            })
        }));
        let mut request = read_only_req();
        request.constraint.timeout_ms = 5;
        let error = gateway.execute(request).await.unwrap_err();
        assert!(error.contains("timed out"));
        assert_eq!(gateway.budget_manager.report().execution_reserved, 0);
    }
}
