import type { PromptLog } from "../types";
import { escapeHtml } from "../security";
import type { SiteLinks } from "./admin";

export const promptLogsTemplate = (logs: PromptLog[], links: SiteLinks): string => `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <title>Prompt Logs - makemy.blog</title>
    <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-gray-50">
    <nav class="bg-white shadow-sm">
        <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
            <div class="flex justify-between h-16">
                <div class="flex-shrink-0 flex items-center">
                    <a href="/admin" class="text-xl font-bold">makemy.blog</a>
                </div>
            </div>
        </div>
    </nav>

    <div class="max-w-7xl mx-auto py-6 sm:px-6 lg:px-8">
        <div class="px-4 py-6 sm:px-0">
            <div class="border-4 border-dashed border-gray-200 rounded-lg p-6">
                <h2 class="text-2xl font-bold mb-6">Prompt Logs</h2>
                
                <div class="overflow-x-auto">
                    <table class="min-w-full divide-y divide-gray-200">
                        <thead class="bg-gray-50">
                            <tr>
                                <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Timestamp</th>
                                <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Site</th>
                                <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Prompt</th>
                                <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">System Prompt</th>
                            </tr>
                        </thead>
                        <tbody class="bg-white divide-y divide-gray-200">
                            ${logs
                              .map(
                                (log) => `
                                <tr>
                                    <td class="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                        ${new Date(
                                          log.timestamp
                                        ).toLocaleString()}
                                    </td>
                                    <td class="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                        ${escapeHtml(links.host(log.site.subdomain))}
                                    </td>
                                    <td class="px-6 py-4 text-sm text-gray-900">
                                        <div class="max-w-lg overflow-hidden">
                                            <code><pre>${escapeHtml(
                                              log.prompt || ""
                                            )}</pre></code>
                                            ${
                                              log.images &&
                                              log.images.length > 0
                                                ? `
                                            <div class="mt-2">
                                                <p class="text-sm font-medium text-gray-700">Images Used:</p>
                                                <div class="flex flex-wrap gap-2 mt-1">
                                                    ${log.images
                                                      .map(
                                                        (img) => `
                                                        <div class="relative">
                                                            <img src="/api/user-images?id=${encodeURIComponent(
                                                              img.id
                                                            )}&subdomain=${encodeURIComponent(
                                                          log.site.subdomain
                                                        )}" 
                                                                 alt="${escapeHtml(
                                                                   img.filename
                                                                 )}"
                                                                 class="w-[100px] h-[100px] object-cover rounded border border-gray-200"
                                                                 title="${escapeHtml(
                                                                   img.filename
                                                                 )}">
                                                        </div>
                                                    `
                                                      )
                                                      .join("")}
                                                </div>
                                            </div>
                                            `
                                                : ""
                                            }
                                        </div>
                                    </td>
                                    <td class="px-6 py-4 text-sm text-gray-900">
                                        <div class="max-w-lg overflow-hidden">
                                            <code><pre>${escapeHtml(
                                              log.system || ""
                                            )}</pre></code>
                                        </div>
                                    </td>
                                </tr>
                            `
                              )
                              .join("")}
                        </tbody>
                    </table>
                </div>
            </div>
        </div>
    </div>
</body>
</html>
`;
