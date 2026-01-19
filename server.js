/**
 * ===============================================================================
 * APEX TITAN v90.1 (CAPITAL-RELATIVE LADDER) - ATOMIC ARBITRAGE
 * ===============================================================================
 * STRATEGY:
 * 1. ANCHOR: Base trade size is calculated from WALLET BALANCE.
 * 2. MULTIPLIER: We attempt 1x (Safe), 10x (Flash), and 100x (Whale).
 * 3. SELECTION: The bot simulates all 3 and executes the largest one that succeeds.
 * ===============================================================================
 */

const cluster = require('cluster');
const os = require('os');
const http = require('http');
const WebSocket = require("ws");
const { 
    ethers, JsonRpcProvider, Wallet, Contract, 
    parseEther, formatEther, Interface 
} = require('ethers');
const { FlashbotsBundleProvider } = require("@flashbots/ethers-provider-bundle");
require('dotenv').config();

// --- AEGIS SHIELD (Error Suppression) ---
process.setMaxListeners(500); 
process.on('uncaughtException', (err) => {
    // Suppress simulation reverts (expected during ladder testing)
    if (err.message.includes('CALL_EXCEPTION') || 
        err.message.includes('estimateGas') || 
        err.message.includes('reverted')) return;
    console.error(`[SYSTEM] ${err.message}`);
});

const TXT = { green: "\x1b[32m", gold: "\x1b[38;5;220m", red: "\x1b[31m", cyan: "\x1b[36m", white: "\x1b[37m" };

// --- CONFIGURATION ---
const PRIVATE_KEY = process.env.PRIVATE_KEY;
const EXECUTOR_ADDRESS = process.env.EXECUTOR_ADDRESS;
const MIN_GAS_RESERVE = parseEther("0.002"); 

const NETWORKS = {
    BASE: {
        chainId: 8453,
        rpc: [process.env.BASE_RPC, "https://mainnet.base.org", "https://base.llamarpc.com"],
        wss: [process.env.BASE_WSS, "wss://base.publicnode.com"].filter(Boolean),
        isL2: true
    },
    ARBITRUM: {
        chainId: 42161,
        rpc: [process.env.ARBITRUM_RPC, "https://arb1.arbitrum.io/rpc"],
        wss: [process.env.ARBITRUM_WSS, "wss://arbitrum-one.publicnode.com"].filter(Boolean),
        isL2: true
    },
    ETHEREUM: {
        chainId: 1,
        rpc: [process.env.ETH_RPC, "https://eth.llamarpc.com"],
        wss: [process.env.ETH_WSS, "wss://ethereum.publicnode.com"].filter(Boolean),
        isL2: false
    }
};

const poolIndex = { BASE: 0, ARBITRUM: 0, ETHEREUM: 0 };

if (cluster.isPrimary) {
    console.clear();
    console.log(`${TXT.gold}╔════════════════════════════════════════════════════════╗`);
    console.log(`║    ⚡ APEX TITAN v90.1 | CAPITAL-RELATIVE LADDER           ║`);
    console.log(`║    TIERS: 1x (Wallet), 10x (Flash), 100x (Flash)       ║`);
    console.log(`╚════════════════════════════════════════════════════════╝${TXT.white}\n`);

    const chainKeys = Object.keys(NETWORKS);
    chainKeys.forEach((chainName) => cluster.fork({ TARGET_CHAIN: chainName }));
    cluster.on('exit', (worker) => cluster.fork({ TARGET_CHAIN: worker.process.env.TARGET_CHAIN }));

} else {
    runWorkerEngine();
}

async function runWorkerEngine() {
    const targetChain = process.env.TARGET_CHAIN;
    const config = NETWORKS[targetChain];
    if (!config) return;

    http.createServer((req, res) => res.end("OK")).listen(8080 + cluster.worker.id);
    await initializeHighPerformanceEngine(targetChain, config);
}

async function initializeHighPerformanceEngine(name, config) {
    const rpcUrl = config.rpc[poolIndex[name] % config.rpc.length];
    const wssUrl = config.wss[poolIndex[name] % config.wss.length];

    const provider = new JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true });
    const wallet = new Wallet(PRIVATE_KEY, provider);
    
    const iface = new Interface(["function executeComplexPath(string[] path, uint256 amount) external payable"]);
    const contract = new Contract(EXECUTOR_ADDRESS, iface, wallet);

    console.log(`${TXT.cyan}[${name}] Worker Ready. Scanning mempool...${TXT.white}`);

    const ws = new WebSocket(wssUrl);
    ws.on('open', () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_subscribe", params: ["newPendingTransactions"] })));
    
    ws.on('message', async (data) => {
        try {
            const payload = JSON.parse(data);
            if (payload.params?.result) {
                // Trigger analysis on every new block/tx event
                await seekMaximumProfit(name, provider, wallet, contract);
            }
        } catch (e) {}
    });

    ws.on('error', () => ws.terminate());
    ws.on('close', () => { 
        poolIndex[name]++; 
        setTimeout(() => initializeHighPerformanceEngine(name, config), 1000); 
    });
}

// --- CORE LOGIC: LADDER SIMULATION ---
async function seekMaximumProfit(chain, provider, wallet, contract) {
    try {
        const balance = await provider.getBalance(wallet.address);
        if (balance < MIN_GAS_RESERVE) return; // Too poor for gas

        const safeCapital = balance - MIN_GAS_RESERVE;
        
        // 1. DEFINE TIERS BASED ON WALLET BALANCE
        const tiers = [
            { 
                label: "SAFE (1x)", 
                amount: safeCapital, 
                isFlash: false 
            },
            { 
                label: "LEVERAGE (10x)", 
                amount: safeCapital * 10n, 
                isFlash: true 
            },
            { 
                label: "WHALE (100x)", 
                amount: safeCapital * 100n, 
                isFlash: true 
            }
        ];

        // 2. SIMULATE ALL TIERS PARALLEL
        // We use estimateGas to check if the transaction would revert
        const results = await Promise.allSettled(tiers.map(async (tier) => {
            // If Flash Loan, we send 0 value. If Self-Funded, we send the amount.
            const txValue = tier.isFlash ? 0n : tier.amount;
            
            // Mock Path (ETH -> USDC -> ETH)
            // In production, this path comes from your AI/Signal engine
            const path = ["ETH", "USDC", "ETH"]; 

            try {
                await contract.executeComplexPath.estimateGas(path, tier.amount, { value: txValue });
                return tier; // Success
            } catch (e) {
                throw new Error("Reverted"); // Failed
            }
        }));

        // 3. PICK WINNER (Largest Successful Trade)
        const successfulTiers = results
            .filter(r => r.status === 'fulfilled')
            .map(r => r.value)
            .sort((a, b) => (a.amount < b.amount) ? 1 : -1); // Sort descending (Big to Small)

        if (successfulTiers.length > 0) {
            const winner = successfulTiers[0]; // Largest valid trade
            await executeTier(chain, wallet, contract, winner);
        }

    } catch (e) {
        // Silent fail (scanning...)
    }
}

async function executeTier(chain, wallet, contract, tier) {
    const txValue = tier.isFlash ? 0n : tier.amount;
    const path = ["ETH", "USDC", "ETH"];

    console.log(`[${chain}] 🚀 EXECUTING TIER: ${tier.label} | Size: ${formatEther(tier.amount)} ETH`);

    try {
        const tx = await contract.executeComplexPath(path, tier.amount, {
            value: txValue,
            gasLimit: 500000n, // Conservative gas limit
            maxPriorityFeePerGas: parseEther("2.0", "gwei")
        });
        
        console.log(`[${chain}] ✅ TX SENT: ${tx.hash}`);
    } catch (e) {
        console.log(`[${chain}] Execution Failed: ${e.message.split('(')[0]}`);
    }
}
