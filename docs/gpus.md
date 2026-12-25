# GPUs

In a service's **Settings → Deploy**, set **GPUs** to how many each replica needs. Optionally add part of a **GPU model** (`A100`, `H100`) and the least **GPU memory** each must have. The service then runs only on a node with that many matching GPUs free. Each replica gets its own, and the container sees only those (check with `nvidia-smi` in its shell). Until a node has them free, the deployment waits and says what for.

GPUs come from a node with NVIDIA GPUs and the NVIDIA container toolkit, such as a [Lambda](adapters/lambda.md) instance. The Nodes page shows each node's GPUs and how many are in use, and warns when a node has GPUs Docker can't use. A node pool with a GPU size grows only for work that asks for its GPUs, so a busy CPU service never starts an expensive machine.
