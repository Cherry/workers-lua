use serde::{Deserialize, Serialize};
use worker::*;

#[derive(Serialize)]
struct Greeting {
    greeting: String,
    items: [u32; 3],
}

#[derive(Deserialize)]
struct EchoIn {
    name: String,
    items: Vec<i64>,
}

#[derive(Serialize)]
struct EchoOut {
    name: String,
    count: usize,
    sum: i64,
}

fn text(body: impl Into<String>) -> Result<Response> {
    Ok(ResponseBuilder::new()
        .with_header("content-type", "text/plain;charset=UTF-8")?
        .fixed(body.into().into_bytes()))
}

fn fib(n: u32) -> u64 {
    if n < 2 {
        n as u64
    } else {
        fib(n - 1) + fib(n - 2)
    }
}

#[event(fetch)]
async fn fetch(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    Router::new()
        .get("/", |_, _| text("Hello World!"))
        .get("/json/:name", |_, ctx| {
            let name = ctx.param("name").map_or("", String::as_str);
            Response::from_json(&Greeting {
                greeting: format!("Hello, {name}!"),
                items: [1, 2, 3],
            })
        })
        .post_async("/echo", |mut req, _| async move {
            let EchoIn { name, items } = req.json().await?;
            Response::from_json(&EchoOut {
                name,
                count: items.len(),
                sum: items.iter().sum(),
            })
        })
        .get("/fib/:n", |_, ctx| {
            let n = ctx.param("n").and_then(|n| n.parse().ok()).unwrap_or(0);
            text(fib(n).to_string())
        })
        .get("/strings", |_, _| {
            let parts: Vec<String> = (0..10000).map(|i| format!("item-{i}")).collect();
            text(parts.join(",").len().to_string())
        })
        .get_async("/kv", |_, ctx| async move {
            let value = ctx.kv("KV")?.get("greeting").text().await?;
            text(value.unwrap_or_else(|| "missing".into()))
        })
        .run(req, env)
        .await
}
